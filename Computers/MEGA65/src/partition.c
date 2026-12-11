#include <stdint.h>

static uint32_t le32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

__attribute__((visibility("default")))
uint32_t find_fat32_lba(uint32_t ptr) {
    const uint8_t *mbr = (const uint8_t *)(uintptr_t)ptr;
    unsigned i;
    if (mbr[510] != 0x55 || mbr[511] != 0xAA) return 0;
    for (i = 0; i < 4; i++) {
        const uint8_t *e = mbr + 446 + i * 16;
        uint8_t type = e[4];
        if (type == 0x0C || type == 0x1C) {
            uint32_t start = le32(e + 8);
            uint32_t count = le32(e + 12);
            if (start && count) return start;
        }
    }
    return 0;
}

static int64_t bsdiff_i64(const uint8_t *p) {
    uint64_t y = p[7] & 0x7f;
    int i;
    for (i = 6; i >= 0; i--) y = y * 256u + p[i];
    return (p[7] & 0x80) ? -(int64_t)y : (int64_t)y;
}

static int range_ok(uint32_t ptr, uint32_t len) {
    return ((uint64_t)ptr + (uint64_t)len) <= 16u * 1024u * 1024u;
}

/* Apply already-decompressed BSDIFF40 control/diff/extra streams.
   Returns 0 on success; negative values identify malformed input. */
__attribute__((visibility("default")))
int32_t apply_bsdiff_blocks(uint32_t old_ptr, uint32_t old_len,
                            uint32_t ctrl_ptr, uint32_t ctrl_len,
                            uint32_t diff_ptr, uint32_t diff_len,
                            uint32_t extra_ptr, uint32_t extra_len,
                            uint32_t out_ptr, uint32_t new_len) {
    const uint8_t *old = (const uint8_t *)(uintptr_t)old_ptr;
    const uint8_t *ctrl = (const uint8_t *)(uintptr_t)ctrl_ptr;
    const uint8_t *diff = (const uint8_t *)(uintptr_t)diff_ptr;
    const uint8_t *extra = (const uint8_t *)(uintptr_t)extra_ptr;
    uint8_t *out = (uint8_t *)(uintptr_t)out_ptr;
    uint32_t cp = 0, dp = 0, ep = 0, np = 0;
    int64_t old_pos = 0;
    if (!range_ok(old_ptr, old_len) || !range_ok(ctrl_ptr, ctrl_len) ||
        !range_ok(diff_ptr, diff_len) || !range_ok(extra_ptr, extra_len) ||
        !range_ok(out_ptr, new_len)) return -1;
    if (new_len > 4u * 1024u * 1024u) return -2;
    while (np < new_len) {
        int64_t add_len, copy_len, seek;
        uint32_t i;
        if ((uint64_t)cp + 24u > ctrl_len) return -3;
        add_len = bsdiff_i64(ctrl + cp); cp += 8;
        copy_len = bsdiff_i64(ctrl + cp); cp += 8;
        seek = bsdiff_i64(ctrl + cp); cp += 8;
        if (add_len < 0 || copy_len < 0 ||
            (uint64_t)np + (uint64_t)add_len + (uint64_t)copy_len > new_len ||
            (uint64_t)dp + (uint64_t)add_len > diff_len ||
            (uint64_t)ep + (uint64_t)copy_len > extra_len) return -4;
        for (i = 0; i < (uint32_t)add_len; i++) {
            int64_t oi = old_pos + (int64_t)i;
            uint8_t old_byte = (oi >= 0 && (uint64_t)oi < old_len) ? old[(uint32_t)oi] : 0;
            out[np + i] = (uint8_t)(diff[dp + i] + old_byte);
        }
        np += (uint32_t)add_len;
        dp += (uint32_t)add_len;
        old_pos += add_len;
        for (i = 0; i < (uint32_t)copy_len; i++) out[np + i] = extra[ep + i];
        np += (uint32_t)copy_len;
        ep += (uint32_t)copy_len;
        old_pos += seek;
    }
    return 0;
}
