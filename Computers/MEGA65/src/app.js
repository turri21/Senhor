// Bundled local BZip2 decoder and BSDIFF40 patch support. No network imports.
// Small, self-contained BZip2 decoder for BSDIFF40 patch streams.
// Supports standard non-randomised BZip2 blocks (the format used by BSDIFF40).
function bzip2Decode(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  let bitPos = 0;
  const readBits = (n) => {
    if (n < 0 || n > 53 || bitPos + n > data.length * 8) throw new Error('Truncated BZip2 stream.');
    let v = 0;
    for (let i = 0; i < n; i++, bitPos++) v = v * 2 + ((data[bitPos >>> 3] >>> (7 - (bitPos & 7))) & 1);
    return v;
  };
  const readU32 = () => readBits(32) >>> 0;
  if (readBits(8) !== 0x42 || readBits(8) !== 0x5a || readBits(8) !== 0x68) throw new Error('BDF patch is not a BZip2-compressed BSDIFF40 stream.');
  const blockSize = readBits(8) - 0x30;
  if (blockSize < 1 || blockSize > 9) throw new Error('Invalid BZip2 block size.');
  const maxBlock = blockSize * 100000;
  const outputChunks = [];
  let totalOut = 0;
  let combinedCrc = 0;
  const push = (arr) => { outputChunks.push(arr); totalOut += arr.length; if (totalOut > 16 * 1024 * 1024) throw new Error('BZip2 output exceeds the safe patch size limit.'); };
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = (i << 24) >>> 0; for (let j = 0; j < 8; j++) c = ((c & 0x80000000) ? ((c << 1) ^ 0x04C11DB7) : (c << 1)) >>> 0; crcTable[i] = c; }
  const crc32Bzip = (arr) => { let crc = 0xffffffff; for (let i = 0; i < arr.length; i++) crc = (((crc << 8) >>> 0) ^ crcTable[((crc >>> 24) ^ arr[i]) & 255]) >>> 0; return (~crc) >>> 0; };
  let lastStreamCrc = 0;
  const magicBlock = 0x314159265359;
  const magicEnd = 0x177245385090;

  while (true) {
    const magic = readBits(48);
    if (magic === magicEnd) { lastStreamCrc = readU32(); break; }
    if (magic !== magicBlock) throw new Error('Invalid BZip2 block marker.');
    const expectedBlockCrc = readU32();
    const randomized = readBits(1);
    if (randomized) throw new Error('Randomised BZip2 blocks are not supported by this browser patcher.');
    const origPtr = readBits(24);

    const inUse16 = new Array(16);
    for (let i = 0; i < 16; i++) inUse16[i] = readBits(1);
    const seq = [];
    for (let i = 0; i < 16; i++) if (inUse16[i]) {
      for (let j = 0; j < 16; j++) if (readBits(1)) seq.push(i * 16 + j);
    }
    const alphaSize = seq.length + 2;
    if (seq.length === 0) throw new Error('Empty BZip2 alphabet.');
    const nGroups = readBits(3);
    const nSelectors = readBits(15);
    if (nGroups < 2 || nGroups > 6 || nSelectors < 1 || nSelectors > 18002) throw new Error('Invalid BZip2 Huffman selector table.');
    const selectors = new Uint8Array(nSelectors);
    const selectorMtf = new Uint8Array(nGroups);
    for (let i = 0; i < nGroups; i++) selectorMtf[i] = i;
    for (let i = 0; i < nSelectors; i++) {
      let j = 0; while (readBits(1)) { if (++j >= nGroups) throw new Error('Invalid BZip2 selector MTF.'); }
      const v = selectorMtf[j];
      for (; j > 0; j--) selectorMtf[j] = selectorMtf[j - 1];
      selectorMtf[0] = v; selectors[i] = v;
    }

    const tables = [];
    for (let g = 0; g < nGroups; g++) {
      let curr = readBits(5);
      const lengths = new Uint8Array(alphaSize);
      for (let i = 0; i < alphaSize; i++) {
        while (readBits(1)) curr += readBits(1) ? -1 : 1;
        if (curr < 1 || curr > 20) throw new Error('Invalid BZip2 Huffman code length.');
        lengths[i] = curr;
      }
      const minLen = Math.min(...lengths), maxLen = Math.max(...lengths);
      const perm = new Uint16Array(alphaSize);
      let pp = 0;
      for (let len = minLen; len <= maxLen; len++) for (let sym = 0; sym < alphaSize; sym++) if (lengths[sym] === len) perm[pp++] = sym;
      const base = new Int32Array(23), limit = new Int32Array(23);
      for (let i = 0; i < alphaSize; i++) base[lengths[i] + 1]++;
      for (let i = 1; i < base.length; i++) base[i] += base[i - 1];
      let vec = 0;
      for (let len = minLen; len <= maxLen; len++) {
        vec += base[len + 1] - base[len];
        limit[len] = vec - 1;
        vec <<= 1;
      }
      for (let len = minLen + 1; len <= maxLen; len++) base[len] = ((limit[len - 1] + 1) << 1) - base[len];
      tables.push({ minLen, maxLen, perm, base, limit });
    }

    const mtf = Uint8Array.from(seq);
    const ll8 = new Uint8Array(maxBlock);
    let nblock = 0, groupNo = 0, groupRemain = 0, table = null;
    const nextSymbol = () => {
      if (groupRemain === 0) {
        if (groupNo >= selectors.length) throw new Error('BZip2 selector stream ended early.');
        table = tables[selectors[groupNo++]]; groupRemain = 50;
      }
      groupRemain--;
      let len = table.minLen, code = readBits(len);
      while (len <= table.maxLen && code > table.limit[len]) { len++; code = code * 2 + readBits(1); }
      if (len > table.maxLen) throw new Error('Invalid BZip2 Huffman code.');
      const idx = code - table.base[len];
      if (idx < 0 || idx >= table.perm.length) throw new Error('BZip2 Huffman symbol is out of range.');
      return table.perm[idx];
    };
    const eob = seq.length + 1;
    while (true) {
      let sym = nextSymbol();
      if (sym === eob) break;
      if (sym === 0 || sym === 1) {
        let run = -1, weight = 1;
        do {
          run += sym === 0 ? weight : 2 * weight;
          if (weight > maxBlock) throw new Error('BZip2 run length overflow.');
          weight *= 2;
          sym = nextSymbol();
        } while (sym === 0 || sym === 1);
        run++;
        if (nblock + run > maxBlock) throw new Error('BZip2 block exceeds its declared size.');
        const ch = mtf[0]; ll8.fill(ch, nblock, nblock + run); nblock += run;
      }
      if (sym === eob) break;
      const idx = sym - 1;
      if (idx < 0 || idx >= mtf.length || nblock >= maxBlock) throw new Error('Invalid BZip2 MTF symbol.');
      const ch = mtf[idx];
      for (let j = idx; j > 0; j--) mtf[j] = mtf[j - 1];
      mtf[0] = ch; ll8[nblock++] = ch;
    }
    if (origPtr >= nblock) throw new Error('BZip2 original pointer is invalid.');

    // Inverse Burrows-Wheeler transform.
    const counts = new Uint32Array(257);
    for (let i = 0; i < nblock; i++) counts[ll8[i] + 1]++;
    for (let i = 1; i < counts.length; i++) counts[i] += counts[i - 1];
    const tt = new Uint32Array(nblock);
    for (let i = 0; i < nblock; i++) tt[counts[ll8[i]]++] = i;
    let t = tt[origPtr];
    const rle = new Uint8Array(nblock);
    for (let i = 0; i < nblock; i++) { rle[i] = ll8[t]; t = tt[t]; }

    // Undo BZip2's first-stage run-length encoding.
    const out = new Uint8Array(Math.min(nblock * 259 + 8, 8 * 1024 * 1024));
    let oi = 0, last = -1, same = 0;
    for (let i = 0; i < rle.length; i++) {
      const ch = rle[i];
      if (oi >= out.length) throw new Error('BZip2 block expands beyond the safe patch size limit.');
      out[oi++] = ch;
      if (ch === last) same++; else { last = ch; same = 1; }
      if (same === 4) {
        if (++i >= rle.length) throw new Error('Truncated BZip2 RLE run.');
        const extra = rle[i];
        if (oi + extra > out.length) throw new Error('BZip2 block expands beyond the safe patch size limit.');
        for (let k = 0; k < extra; k++) out[oi++] = ch;
        last = -1; same = 0;
      }
    }
    const decodedBlock = out.slice(0, oi);
    const actualBlockCrc = crc32Bzip(decodedBlock);
    if (actualBlockCrc !== expectedBlockCrc) throw new Error('BZip2 block checksum failed. The BDF patch may be damaged.');
    combinedCrc = ((((combinedCrc << 1) | (combinedCrc >>> 31)) >>> 0) ^ actualBlockCrc) >>> 0;
    push(decodedBlock);
  }
  if (combinedCrc !== lastStreamCrc) throw new Error('BZip2 stream checksum failed. The BDF patch may be damaged.');
  const result = new Uint8Array(totalOut);
  let off = 0;
  for (const chunk of outputChunks) { result.set(chunk, off); off += chunk.length; }
  return result;
}

function bsdiffInt64(bytes, offset) {
  if (offset + 8 > bytes.length) throw new Error('Truncated BSDIFF control tuple.');
  let value = BigInt(bytes[offset + 7] & 0x7f);
  for (let i = 6; i >= 0; i--) value = value * 256n + BigInt(bytes[offset + i]);
  if (bytes[offset + 7] & 0x80) value = -value;
  if (value < -0x7fffffffn || value > 0x7fffffffn) throw new Error('BSDIFF offset is outside supported ROM size.');
  return Number(value);
}

function applyBsdiff40(oldRom, patchBytes) {
  const patch = patchBytes instanceof Uint8Array ? patchBytes : new Uint8Array(patchBytes);
  if (patch.length < 32 || String.fromCharCode(...patch.subarray(0, 8)) !== 'BSDIFF40')
    throw new Error('This is not a BSDIFF40 .BDF patch. Please select a BDF patch, not an RDF file.');
  const ctrlLen = bsdiffInt64(patch, 8), diffLen = bsdiffInt64(patch, 16), newSize = bsdiffInt64(patch, 24);
  if (ctrlLen < 0 || diffLen < 0 || newSize < 1 || newSize > 4 * 1024 * 1024 || 32 + ctrlLen + diffLen > patch.length)
    throw new Error('The BDF header contains invalid lengths.');
  const ctrl = bzip2Decode(patch.subarray(32, 32 + ctrlLen));
  const diff = bzip2Decode(patch.subarray(32 + ctrlLen, 32 + ctrlLen + diffLen));
  const extra = bzip2Decode(patch.subarray(32 + ctrlLen + diffLen));
  const old = oldRom instanceof Uint8Array ? oldRom : new Uint8Array(oldRom);
  const output = new Uint8Array(newSize);
  let cp = 0, dp = 0, ep = 0, oldPos = 0, newPos = 0;
  while (newPos < newSize) {
    if (cp + 24 > ctrl.length) throw new Error('BDF control stream ended before patch was complete.');
    const addLen = bsdiffInt64(ctrl, cp); cp += 8;
    const copyLen = bsdiffInt64(ctrl, cp); cp += 8;
    const seek = bsdiffInt64(ctrl, cp); cp += 8;
    if (addLen < 0 || copyLen < 0 || newPos + addLen + copyLen > newSize || dp + addLen > diff.length || ep + copyLen > extra.length)
      throw new Error('BDF patch contains an invalid control tuple.');
    for (let i = 0; i < addLen; i++) {
      const oldIndex = oldPos + i;
      output[newPos + i] = (diff[dp + i] + (oldIndex >= 0 && oldIndex < old.length ? old[oldIndex] : 0)) & 0xff;
    }
    newPos += addLen; oldPos += addLen; dp += addLen;
    output.set(extra.subarray(ep, ep + copyLen), newPos);
    newPos += copyLen; ep += copyLen; oldPos += seek;
  }
  if (newPos !== newSize) throw new Error('BDF output size mismatch.');
  return output;
}

const $ = (id) => document.getElementById(id);
let vhdHandle = null;
let romFile = null;
let wasm = null;
let selectedFat = null;

const log = (message, kind = "info") => {
  const box = $("status");
  box.className = `status ${kind}`;
  box.textContent = message;
};
// Keep progress feedback visible between long local processing stages.
const nextPaint = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
function setProgress(prefix, percent, message, indeterminate = false) {
  const wrap = $(`${prefix}ProgressWrap`);
  const bar = $(`${prefix}ProgressBar`);
  const track = wrap && wrap.querySelector(".progress-track");
  const label = $(`${prefix}ProgressText`);
  if (!wrap || !bar || !track || !label) return;
  wrap.hidden = false;
  wrap.classList.toggle("is-indeterminate", indeterminate);
  bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  track.setAttribute("aria-valuenow", String(Math.max(0, Math.min(100, percent))));
  label.textContent = message;
}
function finishProgress(prefix, message) {
  setProgress(prefix, 100, message, false);
}
const setStep = (n, state) => {
  const el = $(`step${n}`);
  if (el) el.dataset.state = state;
};
const u16 = (v, o) => v.getUint16(o, true);
const u32 = (v, o) => v.getUint32(o, true);
const put16 = (v, o, n) => v.setUint16(o, n, true);
const put32 = (v, o, n) => v.setUint32(o, n, true);
const enc = new TextEncoder();

async function loadWasm() {
  if (wasm) return wasm;
  // Embedded WebAssembly keeps the tool usable by opening index.html directly.
  const binary = atob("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");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const result = await WebAssembly.instantiate(bytes, {});
  wasm = result.instance;
  return wasm;
}

let sourceRomFile = null;
let bdfPatchFile = null;
function readBsdiffOffset(bytes, offset) {
  if (offset + 8 > bytes.length) throw new Error("The BDF patch header is truncated.");
  let value = BigInt(bytes[offset + 7] & 0x7f);
  for (let i = 6; i >= 0; i--) value = value * 256n + BigInt(bytes[offset + i]);
  if (bytes[offset + 7] & 0x80) value = -value;
  if (value < 0n || value > 4n * 1024n * 1024n) throw new Error("The BDF patch contains an unsupported size or offset.");
  return Number(value);
}
function handleSourceRomSelection(file) {
  if (!file) return;
  // Accept the Cloanto 910828 source by extension, not by an exact filename.
  // Windows distributions have used several names and capitalization variants.
  const selectedName = file.name.trim().toLowerCase();
  if (!(selectedName.endsWith(".rom") || selectedName.endsWith(".bin"))) {
    log("Please select the original C65 ROM file (.ROM or .BIN).", "error");
    sourceRomFile = null;
    $("sourceRomName").textContent = "No C65 ROM selected";
    updatePatchButton();
    return;
  }
  if (file.size < 65536 || file.size > 4 * 1024 * 1024) {
    log("The selected C65 ROM has an unexpected file size. Please check that it is the original 910828 ROM.", "error");
    sourceRomFile = null;
    $("sourceRomName").textContent = "No C65 ROM selected";
    updatePatchButton();
    return;
  }
  sourceRomFile = file;
  $("sourceRomName").textContent = `${file.name} · ${file.size.toLocaleString()} bytes`;
  updatePatchButton();
}
function handleBdfSelection(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".bdf")) {
    log("Please select a .BDF patch file.", "error");
    return;
  }
  bdfPatchFile = file;
  $("bdfName").textContent = `${file.name} · ${file.size.toLocaleString()} bytes`;
  updatePatchButton();
}
function updatePatchButton() {
  $("patchBtn").disabled = !(sourceRomFile && bdfPatchFile);
}
async function patchC65Rom() {
  if (!sourceRomFile || !bdfPatchFile) return;
  log("Reading the C65 ROM and BDF patch…", "info");
  setProgress("patch", 3, "Reading the original C65 ROM…");
  await nextPaint();
  const oldRom = new Uint8Array(await sourceRomFile.arrayBuffer());
  if (bdfPatchFile.size > 32 * 1024 * 1024) throw new Error("The BDF patch is unexpectedly large; refusing to process it.");
  setProgress("patch", 10, "Reading the BDF patch…");
  await nextPaint();
  const patch = new Uint8Array(await bdfPatchFile.arrayBuffer());
  if (oldRom.length < 65536 || oldRom.length > 4 * 1024 * 1024) throw new Error("The source C65 ROM has an unexpected size.");
  if (patch.length < 32 || String.fromCharCode(...patch.subarray(0, 8)) !== "BSDIFF40")
    throw new Error("This file is not a BSDIFF40 BDF patch. Make sure you selected a .BDF file, not an .RDF file.");
  const ctrlLen = readBsdiffOffset(patch, 8);
  const diffLen = readBsdiffOffset(patch, 16);
  const newSize = readBsdiffOffset(patch, 24);
  if (newSize < 65536 || newSize > 4 * 1024 * 1024 || 32 + ctrlLen + diffLen > patch.length)
    throw new Error("The BDF patch header contains invalid stream lengths.");
  log("Decompressing the BDF patch streams…", "info");
  setProgress("patch", 16, "Decompressing patch control data…", true);
  await nextPaint();
  const ctrl = bzip2Decode(patch.subarray(32, 32 + ctrlLen));
  setProgress("patch", 34, "Decompressing patch differences…", true);
  await nextPaint();
  const diff = bzip2Decode(patch.subarray(32 + ctrlLen, 32 + ctrlLen + diffLen));
  setProgress("patch", 58, "Decompressing additional patch data…", true);
  await nextPaint();
  const extra = bzip2Decode(patch.subarray(32 + ctrlLen + diffLen));
  setProgress("patch", 72, "Preparing WebAssembly patch engine…");
  await nextPaint();
  const instance = await loadWasm();
  const memory = instance.exports.memory;
  const align = (n) => (n + 15) & ~15;
  let cursor = 1024;
  const oldPtr = cursor; cursor = align(cursor + oldRom.length);
  const ctrlPtr = cursor; cursor = align(cursor + ctrl.length);
  const diffPtr = cursor; cursor = align(cursor + diff.length);
  const extraPtr = cursor; cursor = align(cursor + extra.length);
  const outPtr = cursor; cursor = align(cursor + newSize);
  if (cursor > memory.buffer.byteLength) throw new Error("The decompressed patch is too large for the WebAssembly memory limit.");
  const mem = new Uint8Array(memory.buffer);
  mem.set(oldRom, oldPtr); mem.set(ctrl, ctrlPtr); mem.set(diff, diffPtr); mem.set(extra, extraPtr);
  log("Applying the MEGA65 ROM changes in WebAssembly…", "info");
  setProgress("patch", 82, "Applying the MEGA65 ROM changes in WebAssembly…", true);
  await nextPaint();
  const result = instance.exports.apply_bsdiff_blocks(oldPtr, oldRom.length, ctrlPtr, ctrl.length,
    diffPtr, diff.length, extraPtr, extra.length, outPtr, newSize);
  if (result !== 0) throw new Error(`The BDF patch could not be applied (WebAssembly error ${result}). Check that the source ROM matches this patch.`);
  setProgress("patch", 95, "Finalizing MEGA65.ROM…");
  await nextPaint();
  const patched = new Uint8Array(memory.buffer, outPtr, newSize).slice();
  romFile = new File([patched], "MEGA65.ROM", { type: "application/octet-stream" });
  $("downloadRom").hidden = false;
  $("romName").textContent = `MEGA65.ROM · ${patched.length.toLocaleString()} bytes (created in this app)`;
  $("romSize").textContent = `${patched.length.toLocaleString()} bytes`;
  setStep(3, "done");
  updateInstallButton();
  finishProgress("patch", "Complete — MEGA65.ROM is ready.");
  log("Success! Your MEGA65.ROM has been created locally. You can now install it into the VHD below.", "success");
}

async function chooseRom() {
  const [file] = await window.showOpenFilePicker({
    multiple: false,
    types: [{ description: "MEGA65 ROM", accept: { "application/octet-stream": [".ROM", ".BIN"] } }]
  });
  if (["c-65-19910828.rom", "910828.bin"].includes(file.name.toLowerCase())) {
    log("That is the original C65 source ROM, not the patched MEGA65 ROM. Use the built-in BDF patcher in Step 2 first.", "error");
    return;
  }
  romFile = file;
  $("downloadRom").hidden = true;
  $("romName").textContent = file.name;
  $("romSize").textContent = `${file.size.toLocaleString()} bytes`;
  setStep(3, "done");
  updateInstallButton();
  log("ROM selected. Next, select your MEGA65.VHD image.", "success");
}

async function chooseVhd() {
  const [handle] = await window.showOpenFilePicker({
    multiple: false,
    types: [{ description: "MEGA65 virtual hard disk", accept: { "application/octet-stream": [".VHD", ".vhd"] } }]
  });
  vhdHandle = handle;
  const file = await handle.getFile();
  $("vhdName").textContent = handle.name;
  $("vhdSize").textContent = `${(file.size / (1024 ** 3)).toFixed(2)} GiB`;
  updateInstallButton();
  setStep(4, "done");
  log("VHD selected. The app will inspect its partition table before writing anything.", "success");
}

async function readFileRange(file, offset, length) {
  const start = Number(offset);
  const end = start + length;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end > file.size)
    throw new Error("Requested disk range is outside the VHD file.");
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

function ascii(bytes, start, length) {
  return String.fromCharCode(...bytes.slice(start, start + length));
}

async function inspectVhd(file) {
  if (file.size < 1024) throw new Error("This file is too small to be a VHD image.");
  const first = await readFileRange(file, 0, 512);
  if (ascii(first, 0, 8) === "cxsparse")
    throw new Error("This appears to be a dynamically expanding VHD. This first version supports fixed VHD images only; it will not modify this file.");
  const footer = await readFileRange(file, file.size - 512, 512);
  if (ascii(footer, 0, 8) === "conectix") {
    const fv = new DataView(footer.buffer, footer.byteOffset, footer.byteLength);
    const diskType = u32(fv, 60);
    if (diskType === 2)
      throw new Error("This is a dynamically expanding VHD. Please use a fixed-size VHD or make a fixed copy first.");
    if (diskType !== 3)
      throw new Error("Unsupported VHD disk type. Expected a fixed-size VHD.");
  }
  const m = await loadWasm();
  new Uint8Array(m.exports.memory.buffer, 0, 512).set(first);
  const startLba = m.exports.find_fat32_lba(0);
  if (!startLba) throw new Error("No FAT32 LBA partition (type 0x0C) was found in the VHD's MBR.");
  const partitionOffset = BigInt(startLba) * 512n;
  const boot = await readFileRange(file, partitionOffset, 512);
  const b = new DataView(boot.buffer, boot.byteOffset, boot.byteLength);
  const bytesPerSector = u16(b, 11);
  const sectorsPerCluster = boot[13];
  const reservedSectors = u16(b, 14);
  const fatCount = boot[16];
  const fatSize = u32(b, 36);
  const rootCluster = u32(b, 44);
  const totalSectors = u32(b, 32) || u16(b, 19);
  if (ascii(boot, 82, 8).trim() !== "FAT32" || bytesPerSector !== 512 ||
      !sectorsPerCluster || (sectorsPerCluster & (sectorsPerCluster - 1)) ||
      !reservedSectors || !fatCount || !fatSize || rootCluster < 2)
    throw new Error("The first FAT32 partition has an invalid or unsupported FAT32 boot sector.");
  const firstFatSector = BigInt(startLba + reservedSectors);
  const firstDataSector = BigInt(startLba + reservedSectors + fatCount * fatSize);
  const clusterSize = bytesPerSector * sectorsPerCluster;
  const dataSectors = totalSectors - reservedSectors - fatCount * fatSize;
  const clusterCount = Math.floor(dataSectors / sectorsPerCluster);
  if (clusterCount < 1) throw new Error("The FAT32 partition has no usable data clusters.");
  return {
    partitionStart: BigInt(startLba), partitionOffset,
    bytesPerSector, sectorsPerCluster, reservedSectors, fatCount, fatSize,
    rootCluster, totalSectors, clusterSize, clusterCount,
    fatOffset: firstFatSector * 512n,
    fatBytes: fatSize * 512,
    firstDataOffset: firstDataSector * 512n
  };
}

function clusterOffset(fs, cluster) {
  return fs.firstDataOffset + BigInt(cluster - 2) * BigInt(fs.clusterSize);
}
function fatValue(fat, cluster) {
  return new DataView(fat.buffer, fat.byteOffset, fat.byteLength).getUint32(cluster * 4, true) & 0x0FFFFFFF;
}
function setFatValue(fat, cluster, value) {
  new DataView(fat.buffer, fat.byteOffset, fat.byteLength).setUint32(cluster * 4, value >>> 0, true);
}
function isEoc(v) { return v >= 0x0FFFFFF8; }

async function writeAt(writable, offset, bytes) {
  await writable.write({ type: "write", position: Number(offset), data: bytes });
}
async function readCluster(file, fs, cluster) {
  return readFileRange(file, clusterOffset(fs, cluster), fs.clusterSize);
}
async function getChain(file, fs, fat, start) {
  const chain = [];
  let c = start >>> 0;
  const max = fs.clusterCount + 2;
  while (c >= 2 && c < max && chain.length <= fs.clusterCount) {
    chain.push(c);
    const next = fatValue(fat, c);
    if (isEoc(next)) return chain;
    if (next < 2 || next >= max) throw new Error("Corrupt FAT cluster chain detected.");
    c = next;
  }
  throw new Error("FAT cluster chain is cyclic or too long.");
}
const ROM_NAME = new Uint8Array([77,69,71,65,54,53,32,32,82,79,77]); // MEGA65  .ROM
function same11(a, off, b) {
  for (let i=0;i<11;i++) if (a[off+i] !== b[i]) return false;
  return true;
}
function makeShortName(base, ext) {
  const out = new Uint8Array(11); out.fill(32);
  for (let i=0;i<Math.min(8,base.length);i++) out[i]=base.charCodeAt(i);
  for (let i=0;i<Math.min(3,ext.length);i++) out[8+i]=ext.charCodeAt(i);
  return out;
}
function putEntryName(entry, name) { entry.set(name, 0); }
function getEntryCluster(entry) {
  const v = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
  return (v.getUint16(20, true) << 16) | v.getUint16(26, true);
}
function makeDirEntry(name, firstCluster, fileSize) {
  const e = new Uint8Array(32);
  putEntryName(e, name);
  e[11] = 0x20; // archive
  const now = new Date();
  const year = Math.max(0, Math.min(127, now.getFullYear() - 1980));
  const date = (year << 9) | ((now.getMonth()+1) << 5) | now.getDate();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds()/2);
  const v = new DataView(e.buffer);
  put16(v, 14, time); put16(v, 16, date);
  put16(v, 22, time); put16(v, 24, date);
  put16(v, 20, (firstCluster >>> 16) & 0xffff);
  put16(v, 26, firstCluster & 0xffff);
  put32(v, 28, fileSize);
  return e;
}
async function scanRoot(file, fs, fat) {
  const chain = await getChain(file, fs, fat, fs.rootCluster);
  let existing = null, free = null;
  for (const cluster of chain) {
    const bytes = await readCluster(file, fs, cluster);
    for (let off=0; off<bytes.length; off+=32) {
      const first = bytes[off];
      if (first === 0x00) {
        if (!free) free = { offset: clusterOffset(fs, cluster) + BigInt(off), bytes };
        // 0x00 means this and all later entries are free; still scan only this slot.
        return { existing, free, rootChain: chain, lastRoot: chain[chain.length-1] };
      }
      if (first === 0xE5) {
        if (!free) free = { offset: clusterOffset(fs, cluster) + BigInt(off), bytes };
        continue;
      }
      if ((bytes[off+11] & 0x0F) === 0x0F) continue; // LFN entry
      if (same11(bytes, off, ROM_NAME) && !(bytes[off+11] & 0x08)) {
        existing = { offset: clusterOffset(fs, cluster) + BigInt(off), entry: bytes.slice(off,off+32) };
      }
      // backup name collision check is performed separately.
    }
  }
  return { existing, free, rootChain: chain, lastRoot: chain[chain.length-1] };
}
async function nameExists(file, fs, rootChain, fat, name) {
  for (const cluster of rootChain) {
    const bytes = await readCluster(file, fs, cluster);
    for (let off=0;off<bytes.length;off+=32) {
      const first=bytes[off];
      if (first===0x00) return false;
      if (first===0xE5 || (bytes[off+11]&0x0F)===0x0F) continue;
      if (same11(bytes,off,name)) return true;
    }
  }
  return false;
}
async function allocateClusters(fs, fat, count) {
  const allocated = [];
  const limit = Math.min(fs.clusterCount + 2, Math.floor(fat.length / 4));
  for (let c=2;c<limit && allocated.length<count;c++) {
    if (fatValue(fat,c) === 0) allocated.push(c);
  }
  if (allocated.length !== count) throw new Error("Not enough free FAT32 clusters are available.");
  for (let i=0;i<allocated.length;i++)
    setFatValue(fat, allocated[i], i+1<allocated.length ? allocated[i+1] : 0x0FFFFFFF);
  return allocated;
}
async function persistFatEntries(writable, fs, fat, clusters) {
  const unique = [...new Set(clusters)];
  for (let copy=0;copy<fs.fatCount;copy++) {
    const base = fs.fatOffset + BigInt(copy * fs.fatBytes);
    for (const c of unique) {
      const bytes = fat.slice(c*4,c*4+4);
      await writeAt(writable, base + BigInt(c*4), bytes);
    }
  }
}
async function findBackupName(file, fs, rootChain, fat) {
  for (let i=0;i<10;i++) {
    const base = i === 0 ? "M65BACK0" : `M65BACK${i}`;
    const name = makeShortName(base, "BAK");
    if (!(await nameExists(file,fs,rootChain,fat,name))) return name;
  }
  throw new Error("All ten backup filenames are already in use. Rename an older backup and try again.");
}

function updateInstallButton() {
  $("installBtn").disabled = !(romFile && vhdHandle && $("backupConfirm").checked && $("targetConfirm").checked);
}
async function installRom() {
  if (!romFile || !vhdHandle) return;
  if (!$("backupConfirm").checked || !$("targetConfirm").checked)
    throw new Error("Please confirm that you have backed up the VHD and selected the correct image.");
  if (romFile.size < 65536 || romFile.size > 4*1024*1024)
    throw new Error("The selected ROM must be between 64 KiB and 4 MiB.");
  setProgress("install", 3, "Reading MEGA65.ROM…");
  await nextPaint();
  const romBytes = new Uint8Array(await romFile.arrayBuffer());
  setProgress("install", 8, "Checking permission to modify the VHD…");
  await nextPaint();
  const permission = await vhdHandle.queryPermission({ mode: "readwrite" });
  if (permission !== "granted") {
    const granted = await vhdHandle.requestPermission({ mode: "readwrite" });
    if (granted !== "granted") throw new Error("Write permission was not granted.");
  }
  setProgress("install", 15, "Opening and checking the VHD partition table…", true);
  await nextPaint();
  const disk = await vhdHandle.getFile();
  const fs = await inspectVhd(disk);
  setProgress("install", 30, "Reading the FAT32 allocation table…");
  await nextPaint();
  selectedFat = fs;
  if (fs.fatBytes > 64*1024*1024) throw new Error("FAT table is unusually large; refusing to process it.");
  const fat = await readFileRange(disk, fs.fatOffset, fs.fatBytes);
  setProgress("install", 45, "Checking the FAT32 root directory…");
  await nextPaint();
  const root = await scanRoot(disk, fs, fat);
  const backupName = root.existing ? await findBackupName(disk,fs,root.rootChain,fat) : null;

  setProgress("install", 55, "Allocating free space for MEGA65.ROM…");
  await nextPaint();
  const fileClusters = Math.ceil(romBytes.length / fs.clusterSize);
  const newClusters = await allocateClusters(fs, fat, fileClusters);
  let rootExtra = null;
  if (!root.free) {
    rootExtra = (await allocateClusters(fs, fat, 1))[0];
    setFatValue(fat, root.lastRoot, rootExtra);
    setFatValue(fat, rootExtra, 0x0FFFFFFF);
  }

  setProgress("install", 65, "Preparing the VHD for writing…");
  await nextPaint();
  const writable = await vhdHandle.createWritable({ keepExistingData: true });
  try {
    // Write ROM contents into its newly allocated clusters.
    for (let i=0;i<newClusters.length;i++) {
      const block = new Uint8Array(fs.clusterSize);
      const from = i*fs.clusterSize;
      block.set(romBytes.subarray(from, Math.min(from+fs.clusterSize,romBytes.length)));
      await writeAt(writable, clusterOffset(fs,newClusters[i]), block);
      const pct = 65 + Math.round(((i + 1) / newClusters.length) * 22);
      setProgress("install", pct, `Writing ROM data… ${i + 1} of ${newClusters.length} blocks`);
    }

    setProgress("install", 89, "Updating FAT32 directory and allocation records…");
    await nextPaint();
    // Persist new file chain and optional root-directory extension.
    const changed = [...newClusters];
    if (rootExtra !== null) changed.push(root.lastRoot, rootExtra);
    await persistFatEntries(writable,fs,fat,changed);

    let newEntryOffset;
    if (root.free) {
      newEntryOffset = root.free.offset;
    } else {
      const zero = new Uint8Array(fs.clusterSize);
      await writeAt(writable, clusterOffset(fs,rootExtra), zero);
      newEntryOffset = clusterOffset(fs,rootExtra);
    }

    setProgress("install", 95, "Writing MEGA65.ROM directory entry…");
    await nextPaint();
    // Write new directory entry first. The previous ROM remains intact until this succeeds.
    const newEntry = makeDirEntry(ROM_NAME,newClusters[0],romBytes.length);
    await writeAt(writable,newEntryOffset,newEntry);

    // Rename old ROM to a timestamp-independent backup name, preserving its cluster chain.
    if (root.existing) {
      const oldEntry = root.existing.entry.slice();
      oldEntry.set(backupName,0);
      await writeAt(writable,root.existing.offset,oldEntry);
    }
    setProgress("install", 98, "Committing changes to the VHD…", true);
    await nextPaint();
    await writable.close();
  } catch (e) {
    try { await writable.abort(); } catch (_) {}
    throw e;
  }
  return { fs, backupName, bytes: romBytes.length, partition: Number(fs.partitionStart) };
}

// Bind file selection after all picker functions are defined. The real file
// inputs sit over their visible labels, so the browser's native picker is used.
const sourceRomInput = $("sourceRomInput");
const bdfInput = $("bdfInput");
sourceRomInput.addEventListener("change", () => handleSourceRomSelection(sourceRomInput.files && sourceRomInput.files[0]));
bdfInput.addEventListener("change", () => handleBdfSelection(bdfInput.files && bdfInput.files[0]));
$("patchBtn").addEventListener("click", async () => {
  $("patchBtn").disabled = true;
  try { await patchC65Rom(); } catch (e) { setProgress("patch", 0, `Stopped: ${e.message || String(e)}`); log(e.message || String(e), "error"); }
  finally { updatePatchButton(); }
});
$("downloadRom").addEventListener("click", () => {
  if (!romFile) {
    log("Create the MEGA65.ROM first, then download it.", "error");
    return;
  }
  const url = URL.createObjectURL(romFile);
  const link = document.createElement("a");
  link.href = url;
  link.download = "MEGA65.ROM";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  log("MEGA65.ROM download started. The same ROM remains selected for installation into your VHD.", "success");
});

$("chooseRom").addEventListener("click", async () => {
  try { await chooseRom(); } catch (e) { if (e.name !== "AbortError") log(e.message,"error"); }
});
$("chooseVhd").addEventListener("click", async () => {
  try { await chooseVhd(); } catch (e) { if (e.name !== "AbortError") log(e.message,"error"); }
});
$("backupConfirm").addEventListener("change", updateInstallButton);
$("targetConfirm").addEventListener("change", updateInstallButton);
$("installBtn").addEventListener("click", async () => {
  $("installBtn").disabled = true;
  try {
    log("Inspecting the VHD and preparing the FAT32 update…", "info");
    const result = await installRom();
    setStep(5,"done");
    const backupText = result.backupName
      ? ` The previous ROM was preserved as ${String.fromCharCode(...result.backupName.slice(0,8)).trim()}.${String.fromCharCode(...result.backupName.slice(8,11))}.`
      : "";
    finishProgress("install", "Complete — MEGA65.ROM has been installed.");
    log(`Installation complete. MEGA65.ROM was written to FAT32 partition 1 (starting at LBA ${result.partition}).${backupText} The PPC PReP partition was not modified.`, "success");
  } catch (e) {
    setProgress("install", 0, `Stopped: ${e.message || String(e)}`);
    log(e.message || String(e), "error");
  } finally {
    updateInstallButton();
  }
});

if (!("showOpenFilePicker" in window)) {
  log("This browser does not support direct local VHD editing. Please use a recent desktop version of Microsoft Edge or Google Chrome.", "error");
}
