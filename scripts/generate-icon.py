import math
import os
import struct
import zlib

def make_png_rgba(size):
    width = height = size
    raw_rows = bytearray()
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    r_card = size * 0.46
    corner = size * 0.22

    for y in range(height):
        raw_rows.append(0)  # PNG filter type 0
        for x in range(width):
            dx = abs(x - cx)
            dy = abs(y - cy)
            # Rounded squircle SDF
            qx = max(dx - (r_card - corner), 0.0)
            qy = max(dy - (r_card - corner), 0.0)
            dist = math.hypot(qx, qy) - corner

            if dist > 0.8:
                raw_rows.extend((0, 0, 0, 0))
                continue

            alpha = 1.0 if dist < -0.6 else max(0.0, min(1.0, (0.8 - dist) / 1.4))

            # Pure OLED black background (#050508) with subtle neon crimson/violet rim glow
            rim = max(0.0, 1.0 - abs(dist + 1.2) / max(1.5, size * 0.035))
            nx = (x - cx) / (size * 0.5)
            ny = (y - cy) / (size * 0.5)

            # Ambient inner glow
            glow = max(0.0, 1.0 - math.hypot(nx + 0.15, ny + 0.15) * 1.15) * 0.18
            bg_r = int(min(255, 6 + glow * 220 + rim * 255))
            bg_g = int(min(255, 6 + glow * 25 + rim * 42))
            bg_b = int(min(255, 10 + glow * 95 + rim * 95))

            # Centered Play Triangle with sleek rounded/antialiased edges
            # Triangle vertices in normalized [-1..1] coords: (-0.24, -0.34), (-0.24, 0.34), (0.36, 0.0)
            px = nx - 0.03
            py = ny
            in_left = px + 0.25
            # Top & bottom slopes: at px=-0.25 -> |py|<=0.33, at px=0.35 -> |py|<=0.0
            max_y = (0.35 - px) * (0.33 / 0.60)
            tri_sdf = min(in_left, max_y - abs(py)) * (size * 0.5)

            if tri_sdf > -0.8:
                t_cov = max(0.0, min(1.0, (tri_sdf + 0.8) / 1.5))
                # Gradient from #ff2a5f (top-left) to #ff5c8a / #a855f7 (bottom-right)
                grad_t = max(0.0, min(1.0, (nx + ny + 0.6) / 1.2))
                fg_r = int(255 * (1.0 - grad_t * 0.12))
                fg_g = int(42 * (1.0 - grad_t) + 75 * grad_t)
                fg_b = int(95 * (1.0 - grad_t) + 185 * grad_t)

                out_r = int(bg_r * (1.0 - t_cov) + fg_r * t_cov)
                out_g = int(bg_g * (1.0 - t_cov) + fg_g * t_cov)
                out_b = int(bg_b * (1.0 - t_cov) + fg_b * t_cov)
            else:
                out_r, out_g, out_b = bg_r, bg_g, bg_b

            raw_rows.extend((out_r, out_g, out_b, int(alpha * 255)))

    def png_chunk(chunk_type, data):
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), 9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", idat)
        + png_chunk(b"IEND", b"")
    )

def build_ico(sizes, out_ico_path, out_png_path):
    os.makedirs(os.path.dirname(out_ico_path), exist_ok=True)
    os.makedirs(os.path.dirname(out_png_path), exist_ok=True)

    png_blobs = []
    for sz in sizes:
        blob = make_png_rgba(sz)
        png_blobs.append((sz, blob))
        if sz == 256:
            with open(out_png_path, "wb") as pf:
                pf.write(blob)

    # ICO Header: Reserved=0, Type=1 (ICO), Count=len(sizes)
    header = struct.pack("<HHH", 0, 1, len(png_blobs))
    offset = 6 + 16 * len(png_blobs)
    entries = bytearray()
    payload = bytearray()

    for sz, blob in png_blobs:
        w_byte = 0 if sz >= 256 else sz
        h_byte = 0 if sz >= 256 else sz
        entries.extend(struct.pack("<BBBBHHII", w_byte, h_byte, 0, 0, 1, 32, len(blob), offset))
        payload.extend(blob)
        offset += len(blob)

    with open(out_ico_path, "wb") as f:
        f.write(header + entries + payload)
    print(f"Generated {out_ico_path} ({os.path.getsize(out_ico_path)} bytes) and {out_png_path}")

if __name__ == "__main__":
    root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    build_ico(
        [256, 64, 48, 32, 16],
        os.path.join(root, "assets", "icon.ico"),
        os.path.join(root, "src", "renderer", "icon.png"),
    )
