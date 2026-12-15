# Fork-only (nonspaced releases). Prints where an AppImage's squashfs starts: the end of its ELF
# runtime, which is the section header table's end (64-bit little-endian ELF).
import struct
import sys

with open(sys.argv[1], "rb") as f:
    h = f.read(64)
assert h[:4] == b"\x7fELF" and h[4] == 2 and h[5] == 1, "not a 64-bit little-endian ELF"
shoff = struct.unpack_from("<Q", h, 0x28)[0]
shentsize, shnum = struct.unpack_from("<HH", h, 0x3A)
print(shoff + shentsize * shnum)
