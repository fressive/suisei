# PNG Container Forensics Field Playbook

## Scope

Applies to: PNG files pulled from CTF boxes, IR engagements, uploaded files, malware staging directories, and end-user screenshots. The unit of analysis is the **file as a byte container**, not the rendered image.

Required access: shell on a host with `pngcheck`, `exiftool`, `binwalk`, `7z`/`unzip`, and a scripting runtime (Python 3) for the chunk walker.

## Chunk Layout Reference

| Field | Size | Notes |
|---|---|---|
| Signature | 8 bytes | `89 50 4E 47 0D 0A 1A 0A` |
| Chunk length | 4 bytes, big-endian | payload length only, excludes type/CRC |
| Chunk type | 4 bytes | ASCII letters; case encodes properties |
| Chunk data | length bytes | |
| Chunk CRC | 4 bytes | covers type + data |

Chunk type letter semantics:

- First letter uppercase → **critical** (decoder must understand it); lowercase → **ancillary** (decoder may ignore it).
- Second letter uppercase → **public** chunk namespace; lowercase → **private** namespace.
- Third letter → reserved, must be uppercase.
- Fourth letter → safe-to-copy flag.

| Type | Class | What investigators care about |
|---|---|---|
| `IHDR` | critical | Must be first chunk; holds width/height/depth/color type |
| `PLTE` | critical-ish | Palette for indexed images; also a payload-smuggling slot |
| `IDAT` | critical | Image data, zlib-compressed; multiple consecutive chunks legal |
| `IEND` | critical | Must be last; `IEND` + CRC = `AE 42 60 82` |
| `tEXt` | ancillary | Uncompressed keyword/value metadata |
| `zTXt` | ancillary | Compressed keyword/value metadata |
| `iTXt` | ancillary | UTF-8, optionally compressed, with language fields |
| `eXIf` | ancillary | EXIF payload |
| `iCCP` | ancillary | Embedded ICC color profile (often zlib-compressed) |
| `sPLT` / `hIST` | ancillary | Suggested palette / histogram |

## When to use: container triage

Use this whenever you have an unexplained PNG and need to know what else is inside it. Run all four before doing any pixel-level or LSB work.

1. Identify the file type and note any mismatch with the extension.

```
file suspect.png
```

2. Validate chunk structure; CRC errors and malformed lengths surface here.

```
pngcheck -vp suspect.png
```

3. Dump all metadata, including unknown and duplicated groups.

```
exiftool -a -u -g1 suspect.png
```

4. Look for readable strings that indicate embedded payloads.

```
strings -n 6 suspect.png | head
```

5. Carve embedded containers and archives.

```
binwalk -eM suspect.png
```

### Triage signals

| Signal | Interpretation |
|---|---|
| `tEXt` / `zTXt` / `iTXt` / `eXIf` / `iCCP` present | Metadata may carry operational data, not just camera info |
| CRC error or impossible chunk length | Chunks were hand-crafted or the file was edited outside a PNG editor |
| "additional data after IEND chunk" | Trailing payload or crop-overwrite residue |
| Second `IEND` marker | Concatenated images or forged trailer |
| `IDAT` after the apparent file end | Cropped-screenshot residue, partially recoverable |
| File is simultaneously a valid PNG and a valid ZIP/PDF/script | Polyglot; carve and test both interpretations |

Minimum valid structure: `IHDR` first, one or more consecutive `IDAT`, `IEND` last. Anything else is worth explaining.

## When to use: trailing data after IEND

Use when the PNG renders normally but you suspect hidden content. Everything appended after the structural `IEND` is invisible to most decoders and is a common carrier for stego payloads, polyglots, malware staging, and stale image bytes from buggy editors.

1. Ask the validator about the trailer.

```
pngcheck -v suspect.png
```

Expected hit: a line reporting additional data after the IEND chunk.

2. Confirm with metadata tool trailer warnings.

```
exiftool suspect.png
```

3. Count `IEND` signatures as a hint.

```
grep -aboa $'IEND\xAE\x42\x60\x82' suspect.png
```

More than one hit is suspicious. This is a hint only — the same byte sequence can appear inside chunk data or in a deliberately forged trailer. Authoritative carving requires walking the length-prefixed chunk chain from the signature and stopping at the first structurally valid `IEND`; use the walker in the next section and take its trailer file as ground truth.

4. Try archive parsers directly against the PNG, then against the carved trailer.

```
7z l suspect.png
unzip -l suspect.png
```

## When to use: chunk walker (authoritative parse and carve)

Use whenever you need exact chunk boundaries, CRC validation, the true end of the image, or raw bytes of a specific ancillary chunk. Grepping for a type name inside compressed `IDAT` data produces false hits; parse the structure instead.

Preconditions: Python 3. Save as `pngwalk.py`.

1. Write the walker.

```python
#!/usr/bin/env python3
"""Parse PNG chunks: validate bounds + CRC, dump ancillary payloads, save trailer."""
import struct, sys, zlib

def chunks(data):
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise SystemExit("not a PNG (bad signature)")
    off, n = 8, len(data)
    while off + 8 <= n:
        (length,) = struct.unpack(">I", data[off:off + 4])
        ctype = data[off + 4:off + 8]
        end = off + 12 + length
        if end > n:
            raise SystemExit(f"truncated chunk {ctype!r} at 0x{off:x} (want {length} bytes)")
        payload = data[off + 8:off + 8 + length]
        (crc,) = struct.unpack(">I", data[off + 8 + length:end])
        calc = zlib.crc32(ctype + payload) & 0xffffffff
        yield off, length, ctype, payload, crc, calc
        if ctype == b"IEND":
            return off, end
        off = end

def main(path):
    data = open(path, "rb").read()
    trailer = None
    for off, length, ctype, payload, crc, calc in chunks(data):
        kind = ctype.decode("latin1")
        status = "OK" if crc == calc else f"CRC-BAD(want {crc:08x} got {calc:08x})"
        print(f"0x{off:08x} {kind:4s} len={length:<8d} {status}")
        if ctype not in (b"IHDR", b"PLTE", b"IDAT", b"IEND"):
            safe = kind.replace("/", "_")
            out = f"chunk-{safe}.bin"
            open(out, "wb").write(payload)
            print(f"         -> wrote {out}")
        if ctype == b"IEND":
            trailer = data[off + 12:]
    if trailer:
        open("png-trailer.bin", "wb").write(trailer)
        print(f"trailer: {len(trailer)} bytes -> png-trailer.bin")
    else:
        print("no structural IEND found; file is truncated")

if __name__ == "__main__":
    main(sys.argv[1])
```

2. Run it and read the report.

```
python3 pngwalk.py suspect.png
```

3. Interpret output.

| Output | Meaning |
|---|---|
| `CRC-BAD` | Chunk was hand-edited or corrupted; treat payload as untrusted |
| `chunk-<TYPE>.bin` written | Ancillary payload exported raw; inspect with `file` and `binwalk` |
| `trailer: N bytes -> png-trailer.bin` | Bytes after the structural `IEND`; the payload of interest in polyglot/stego cases |
| `no structural IEND found` | File truncated or deliberately malformed; recover `IDAT` fragments manually |

4. Triage every exported blob.

```
file chunk-*.bin
binwalk -eM chunk-*.bin
```

## When to use: recovering cropped or redacted screenshots (aCropalypse class)

Use when a screenshot was supposedly cropped, whited-out, or redacted with an editor that overwrote the PNG without truncating the old file. Bytes of the previous image remain after `IEND`, and in some cases extra `IDAT` fragments can be partially reconstructed.

Known affected families (check the reporting environment before assuming the redaction is trustworthy): Google Pixel "Markup" screenshots (aCropalypse) and the Windows Snipping Tool save path. Partial recovery of the original screenshot is possible when trailing data survives.

1. Check for a trailer.

```
pngcheck -v screenshot.png
```

2. Confirm the metadata tool flags it.

```
exiftool screenshot.png | grep -i trailer
```

3. Enumerate `IDAT` occurrences.

```
grep -aboa 'IDAT' screenshot.png
```

4. Enumerate `IEND` markers.

```
grep -aboa $'IEND\xAE\x42\x60\x82' screenshot.png
```

5. Apply the escalation criteria.

| Observation | Action |
|---|---|
| `pngcheck` reports additional data after IEND | Proceed to chunk walker; expect a non-empty `png-trailer.bin` |
| More than one `IEND` | File is a concatenation or was overwritten in place; carve each region |
| `IDAT` chunks found past the apparent end | Try partial reconstruction from the trailing stream |
| Editor/device known to be affected | Attempt recovery even if trailer checks look clean |

6. Run the chunk walker and attempt reconstruction on the extracted stream.

```
python3 pngwalk.py screenshot.png
binwalk -eM png-trailer.bin
```

7. If `png-trailer.bin` contains a zlib stream, decompress it and prepend the original header.

```
python3 -c "import zlib,sys;open('recovered.raw','wb').write(zlib.decompress(open('png-trailer.bin','rb').read()))"
```

Replace `png-trailer.bin` with the carved fragment that actually holds the zlib stream. Then rebuild by concatenating the original `IHDR` and `PLTE` chunks with the recovered scanlines, or by assembling `IHDR` + recovered `IDAT` + `IEND` with correct CRCs.

8. Before declaring the redaction sound, verify the recovered image against the visible region. If bytes of the removed content are present, treat the redaction as a disclosure failure and flag it as such.

## When to use: unknown ancillary chunk carrying an attacker payload

Use when a PNG is served or stored and something later processes its raw bytes. An attacker can place arbitrary bytes in an ancillary chunk **before** `IEND`. Ordinary decoders ignore unknown ancillary chunks, so opening the PNG does not execute anything — but a script that fetches the image as bytes can read and use the payload. Original research demonstrated a compressed and encrypted custom chunk; a later browser-based example fed the extracted bytes as HTML or as a download.

Preconditions: the chunk must sit before `IEND` to survive decoders that stop at `IEND`.

1. Enumerate chunk types in order.

```
python3 pngwalk.py suspect.png
```

2. Flag private-namespace and unknown types.

| Type pattern | Meaning |
|---|---|
| First letter lowercase | Ancillary — safe for decoders to skip |
| Second letter lowercase | Private namespace — no public meaning, ideal for smuggling |
| First letter lowercase, second uppercase (e.g. `pAMP`) | Public namespace despite being invented for the demo; treat any unknown type as payload-bearing |

3. Extract and characterize the payload.

```
file chunk-paMP.bin
binwalk -eM chunk-paMP.bin
xxd chunk-paMP.bin | head
```

4. Attempt decompression/decryption only after confirming the encoding.

```
python3 -c "import zlib;open('chunk-paMP.dec','wb').write(zlib.decompress(open('chunk-paMP.bin','rb').read()))"
```

5. Establish reachability: confirm whether any server-side or client-side code path reads the image as bytes rather than decoding it. Payload placement is inert until that path exists.

6. Report the finding with the exact chunk offset, type, and length so the removal is surgical — strip the chunk and rewrite the CRC chain rather than re-encoding the image.

## When to use: metadata chunk review (tEXt / zTXt / iTXt / eXIf / iCCP)

Use for IR triage, attribution, and hunting for staging indicators or operator notes left in image metadata.

1. Dump all groups, including unknown and duplicate tags.

```
exiftool -a -u -g1 suspect.png
```

2. Show only text-ish tags.

```
exiftool -a -u -g1 -text suspect.png
```

3. Decompress `zTXt` and `iTXt` payloads if the raw view is unreadable.

```
python3 -c "import zlib;open('ztxt.out','wb').write(zlib.decompress(open('chunk-zTXt.bin','rb').read()))"
strings -n 4 ztxt.out
```

4. Compare against known-good reference images for unexpected fields.

5. Export clean images for publishing: strip ancillary chunks with `exiftool -all= ` or re-encode, then re-run `pngcheck -vp` to confirm structure is still valid.

## When to use: palette / PLTE payload smuggling

Use when a PNG passes through server-side image processing that preserves ancillary or palette data while rewriting `IDAT` — some PHP image pipelines re-encode pixel data but keep other chunk contents. `PLTE` is a legal chunk for indexed images and also functions as an arbitrary-byte slot.

1. Confirm palette presence and size.

```
pngcheck -vp suspect.png
```

2. Export the palette bytes.

```
python3 pngwalk.py suspect.png
```

3. Check whether the palette is a plausible palette.

| Test | Command | Reading |
|---|---|---|
| Palette length matches 3×bit depth for indexed images | `python3 -c "d=open('chunk-PLTE.bin','rb').read();print(len(d), len(d)%3)"` | Non-multiple-of-3 in an indexed PNG suggests non-palette data |
| Payload entropy | `binwalk -eM chunk-PLTE.bin` | Embedded archives or executables show up here |
| Printable ratio | `strings -n 8 chunk-PLTE.bin` | Long readable strings inside a palette are anomalous |

4. Test the same for `tEXt` and `IDAT`-adjacent smuggling: re-run the pipeline against the sample and diff chunk lists before and after.

```
pngcheck -vp original.png
pngcheck -vp processed.png
```

5. Report the preservation behaviour (which chunks survive the pipeline) as the actual vulnerability — the chunk smuggling is only a delivery mechanism.

## When to use: polyglot confirmation

Use when a PNG also behaves as another file type: an upload bypass, a WAF evasion, or a multi-parser disagreement.

1. Test with archive and document parsers.

```
7z l suspect.png
unzip -l suspect.png
file suspect.png
```

2. Confirm the second interpretation survives the server's parsing path, not just local tools.

3. Check for embedded magic bytes inside the chunk stream.

```
binwalk -eM suspect.png
```

4. Compare the server-side declared content type with the actual sniffed type; mismatches between extension, `Content-Type`, and magic bytes are the finding.

5. Produce a minimal reproducer: the smallest PNG that a given parser accepts as both PNG and the target format.

## When to use: chunk-level validation triage summary

Use `pngcheck` output as a decision tree.

| `pngcheck` finding | Next technique |
|---|---|
| CRC error in a named chunk | Chunk walker; treat that chunk's bytes as attacker-controlled |
| Bad chunk length | Chunk walker; bounds validation stops false parsing |
| Additional data after IEND | Trailer analysis / aCropalypse recovery |
| Multiple IEND markers | Concatenation analysis; carve per region |
| Unknown ancillary chunk | Unknown-chunk payload extraction |
| Unexpected `tEXt` / `iCCP` / `eXIf` | Metadata chunk review |
| `PLTE` size inconsistent with color type | Palette smuggling analysis |
| No errors, file "looks clean" | Move to LSB / bit-plane stego; the container is clean |

## Hardening notes for defenders

- Strip ancillary chunks at ingestion: `exiftool -all= file.png` and re-validate with `pngcheck -vp`.
- Serve images with `Content-Disposition: attachment` and a `nosniff` header to cut off polyglot reinterpretation.
- Enforce decoder agreement: reject files where a PNG parser and a ZIP/PDF parser disagree on the same bytes.
- Require re-encoding of screenshots and uploads; never trust an editor's "crop" or "redact" to remove prior image data.
- Watch for PNGs where `IHDR` is not the first chunk or `IEND` is not the last — that pattern is nearly always non-native generation.
