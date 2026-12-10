# Stego Field Playbook

## Triage: Identify the Real Container

**When to use:** Always, before any content-level technique. Most "image" CTF stego is actually a polyglot, an archive, or a payload in metadata.

Actions:

1. Confirm the file type by magic bytes, not by extension.
   ```bash
   file -b suspicious.bin
   xxd -l 64 suspicious.bin
   ```
2. Detect polyglots / trailing appended data.
   ```bash
   binwalk suspicious.bin
   binwalk -E --dd='.*:cm[^:]*:(.*)' suspicious.bin   # carve all embedded/significant blobs
   ```
3. List structured metadata before touching pixels.
   ```bash
   exiftool -a -u -g1 suspicious.bin
   strings -n 6 suspicious.bin | head -50
   ```
4. Compute hashes and sizes; record the pristine original when available (baseline diff is the highest-yield stego signal).
   ```bash
   sha256sum suspicious.bin
   ```
5. Branch: image → "Images"; audio/video → "Audio & Video"; PDF/Office → "Documents"; text → "Text Stego".

| Signal | Likely branch | First tool |
|---|---|---|
| `PK\x03\x04` at offset 0 | archive/OOXML | `unzip -l` |
| `%PDF` | document | `pdfinfo` |
| RIFF/WAVE, OggS, fLaC | audio | `ffprobe` |
| `\x89PNG`, `\xFF\xD8\xFF`, `GIF8` | image | `pngcheck`/`identify` |
| High-entropy tail after valid EOF | appended payload | `binwalk`, `xxd` tail |
| Text with invisible bytes | text stego | `xxd`, `cat -A` |

## Images

### PNG Bit-Plane / LSB Extraction

**When to use:** PNG or BMP with correct headers and dimensions but content that yields no useful strings.

Preconditions: Ruby with `zsteg` (`gem install zsteg`), or `stegsolve` (ImageMagick + zbar) for batch mode.

Actions:

1. Confirm the PNG structure is intact and inspect chunk layout.
   ```bash
   pngcheck -v suspicious.png
   ```
2. Dump every chunk (order, length, type) — anomalous or reordered chunks are a common flag.
   ```bash
   python3 -c "
 import struct,sys
   d=open(sys.argv[1],'rb').read(); i=8
   while i<len(d):
       ln=struct.unpack('>I',d[i:i+4])[0]; t=d[i+4:i+8].decode('latin1')
       print(i,t,ln); i+=12+ln
   " suspicious.png
   ```
3. Run LSB sweeps across color orders and bit depths.
   ```bash
   zsteg -a suspicious.png
   zsteg -a --bits 1 --order lsb suspicious.png
   zsteg -e sr,sb,sl,bgr,rgb,br,bgr,rgb suspicious.png > out.txt
   ```
4. Try inverted channel order and per-plane extraction.
   ```bash
   zsteg -a --channel bgr suspicious.png
   ```
5. Try bit planes other than LSB (bit 1, 2, ... encode differently).
   ```bash
   zsteg -a --bits 2 suspicious.png
   ```
6. Batch every file in a directory and grep for readable output.
   ```bash
   for f in *.png; do echo "== $f"; zsteg -a "$f" 2>/dev/null | grep -iE '[a-z]{4,}' | head; done
   ```
7. BMP: parse the54-byte header manually — check pixel offset, row padding, and bit depth (1/4/8/24-bit).
   ```bash
   python3 -c "
   import struct,sys
   d=open(sys.argv[1],'rb').read()
   off=struct.unpack('<I',d[10:14])[0]; hs=struct.unpack('<I',d[14:18])[0]
   w,h=struct.unpack('<ii',d[18:26]); bpp=struct.unpack('<H',d[28:30])[0]
   print('off',off,'hdr',hs,'w',w,'h',h,'bpp',bpp,'declared',off+hs+((w*bpp//8+3)//4*4)*abs(h),'actual',len(d))
   " suspicious.bmp
   ```

### JPEG Steganography

**When to use:** JPEG where strings/EXIF are clean but a passphrase-based hide is plausible, or where the file has extra bytes after `FFD9`.

Preconditions: `steghide` (GNU, supports JPEG/BMP/Audio/ELF); `outguess` (legacy, JPEG) and `jsteg` (LSB in DCT coefficients) for unkeyed variants; `exiftool` for metadata.

Actions:

1. Test for a passphrase-protected `steghide` embed.
   ```bash
   steghide info suspicious.jpg                 # asks for passphrase; try "" then wordlist
   steghide extract -sf suspicious.jpg -p '' -xf out.txt
   steghide extract -sf suspicious.jpg -p 'password' -xf out.txt
   ```
2. Brute-force a small wordlist (steghide requires a non-empty passphrase unless embedded with empty).
   ```bash
   while read p; do steghide extract -sf suspicious.jpg -p "$p" -xf "out_$p" -f 2>/dev/null && echo "HIT: $p" && break; done < wordlist.txt
   ```
3. Unkeyed DCT LSB (jsteg).
   ```bash
   jsteg reveal suspicious.jpg > out.txt
   ```
4. Legacy `outguess` (keyless default: random LSB permutation).
   ```bash
   outguess -r suspicious.jpg out.txt
   outguess -k '' -r suspicious.jpg out.txt
   ```
5. Check for data appended after the EOI marker.
   ```bash
   python3 -c "
   import sys
   d=open(sys.argv[1],'rb').read(); i=d.rfind(b'\xff\xd9')
   print('EOI at',i,'trailing bytes:',len(d)-i-2)
   " suspicious.jpg
   ```
 ```bash
   tail -c +$(( $(grep -abo $'\xff\xd9' suspicious.jpg | tail -1 | cut -d: -f1) + 2 )) suspicious.jpg > tail.bin
   xxd tail.bin | head
   ```

### GIF and Multi-Frame Tricks

**When to use:** GIF challenges (palette stego, frame-to-frame delta, text in comment extension) or "GIF that is also something else".

Actions:

1. Split and inventory frames.
   ```bash
   identify suspicious.gif
   convert suspicious.gif frame_%03d.png
   ```
2. Extract the comment extension block (often holds plaintext).
   ```bash
   python3 -c "
   import sys
   d=open(sys.argv[1],'rb').read()
   i=d.find(b'!\xff\xfe')
   if i>=0:
       n=d[i+3]; print(repr(d[i+4:i+4+n]))
   else: print('no comment')
   " suspicious.gif
   ```
3. Diff consecutive frames — moving pixels encode data.
   ```bash
   convert suspicious.gif -coalesce frame_%03d.png
   compare -metric AE frame_000.png frame_001.png diff_01.png 2>&1
   ```
4. Inspect the palette: two adjacent or near-identical colors differing in LSB, or an odd number of entries.
   ```bash
   convert suspicious.gif -unique-colors txt: | head -40
   ```
5. Check bytes after the GIF trailer `0x3B`.
   ```bash
   python3 -c "
   import sys;d=open(sys.argv[1],'rb').read();i=d.rfind(b';\n');print('trailer at',i,'trailing',len(d)-i-1)
   " suspicious.gif
   ```

### Metadata and Embedded Objects

**When to use:** Any image with a clean render but suspicious sidecar fields.

Actions:

1. Dump all metadata, including XMP/IPTC and binary tags.
   ```bash
   exiftool -a -u -G1 -s suspicious.jpg
   exiftool -b -Comment suspicious.jpg > comment.bin
   ```
2. Look for steganography hints in the metadata itself (comments naming tools/keys).
   ```bash
   exiftool -Comment -Description -Software -XMP:all suspicious.png
   ```
3. Carve anything appended or embedded (works for PNG chunks, GIF blocks, PDFs).
   ```bash
   binwalk suspicious.png
   foremost -o carved suspicious.png
   ```

## Audio & Video

### Spectrogram Messages

**When to use:** WAV/MP3 renders as noise or a flat tone but hides a visual message; classic CTF pattern.

Preconditions: `ffmpeg` (for extraction), `sox`; analysis in Audacity or `ffmpeg` + image conversion.

Actions:

1. Probe the container and duration.
   ```bash
   ffprobe -hide_banner suspicious.wav 2>&1 | tail -5
   soxi suspicious.wav
   ```
2. Generate a spectrogram across a wide frequency span and high resolution.
   ```bash
   sox suspicious.wav -n spectro.wav
   ffmpeg -i suspicious.wav -lavfi "showspectrumpic=s=2000x1000:legend=1:scale=log" spectro.png
   ffmpeg -i suspicious.wav -lavfi "showspectrumpic=s=2000x1000:stop=22000:fscale=lin:color=intensity" spectro_lin.png
   ```
3. Read text from the spectrogram (OCR/manual). Compare both log and linear scales — log reveals low-energy carriers.
4. Sweep time slices for short bursts at narrow bandwidth (binary FSK).
   ```bash
   for t in 0 5 10 15 20 25 30; do ffmpeg -y -ss $t -i suspicious.wav -lavfi "showspectrumpic=s=1200x600" sp_$t.png; done
   ```
5. Demodulate a suspected FSK carrier manually.
   ```bash
   sox suspicious.wav -n -r 8000 -c 1 raw.raw
   python3 -c "
   import numpy as np,sys
   x=np.fromfile(sys.argv[1],dtype=np.int16)
   w=np.hanning(len(x)); X=np.abs(np.fft.rfft(x*w))
   f=np.fft.rfftfreq(len(x),1/8000)
   # find peak carriers, then map symbol duration to bits
   print(np.argsort(X)[-10:][::-1], f[np.argsort(X)[-10:][::-1]])
   " raw.raw
   ```

### Audio LSB and Hidden Streams

**When to use:** Audio whose samples carry a payload; WAV stereo with one channel clean.

Actions:

1. Inspect per-channel statistics — a suspicious channel may be pure noise or pure LSB pattern.
   ```bash
   sox suspicious.wav -n stat2>&1
   ffmpeg -i suspicious.wav -map_channel0.0 -f s16le left.raw -map_channel 0.1 -f s16le right.raw
   ```
2. Extract LSBs of the 16-bit samples directly.
   ```bash
   python3 -c "
   import numpy as np,sys
   x=np.fromfile(sys.argv[1],dtype='<i2').astype(np.uint16)
   bits=(x&1).astype(np.uint8)
   b=np.packbits(bits)
   sys.stdout.buffer.write(b[:len(b)//8])
   " left.raw > lsb.bin
   xxd lsb.bin | head
   ```
3. Try per-channel and inter-channel difference LSBs.
   ```bash
   python3 -c "
   import numpy as np,sys
   l=np.fromfile('left.raw',dtype='<i2'); r=np.fromfile('right.raw',dtype='<i2')
   n=min(len(l),len(r)); d=(l[:n]-r[:n]).astype(np.uint16)
   sys.stdout.buffer.write(np.packbits((d&1).astype(np.uint8)))
   " > diff.bin
   ```
4. `steghide` also handles WAV/FLAC/AU with a passphrase.
   ```bash
   steghide info suspicious.wav
   steghide extract -sf suspicious.wav -p 'key' -xf out.bin
   ```
5. Detect appended data after the audio payload.
   ```bash
   binwalk suspicious.wav
   ```

### DTMF / Tone Sequences

**When to use:** Audio that sounds like beeps, or a dial-tone-like carrier that encodes digits.

Preconditions: `multimon-ng` (apt: `multimon-ng`), or `dtmf` from `libdtmf`; `sox` for slicing.

Actions:

1. Decode DTMF digits.
   ```bash
   multimon-ng suspicious.wav
   sox suspicious.wav -n -t raw -r 8000 -c 1 dtmf.raw
   ```
2. Manually measure tone durations (short/long = bits or Morse).
   ```bash
   sox suspicious.wav -n spectro.png2>/dev/null || ffmpeg -y -i suspicious.wav -lavfi "showspectrumpic=s=1600x800" spectro.png
   ```
3. Extract and decode Morse from tone on/off durations.
   ```bash
   python3 -c "
   import sys,wave,numpy as np
   w=wave.open(sys.argv[1]); n=w.getnframes(); x=np.frombuffer(w.readframes(n),dtype='<i2').astype(float)
   env=np.abs(x); on=env>env.max()*0.2   # run-length encode on/off, map1 unit=dot,3= dash,7=gap
   d=np.diff(on.astype(int)); edges=np.where(d!=0)[0]+1
   print(edges[:50])
   " suspicious.wav
   ```

### Video Stego

**When to use:** MP4/MKV where frames encode data or the container carries extra streams.

Actions:

1. Inventory streams — a hidden data/subtitle/audio track is a common carrier.
   ```bash
   ffprobe -hide_banner -show_streams suspicious.mp4
   ffmpeg -i suspicious.mp4 -map 0 -c copy -f null -
   ```
2. Extract every track and each frame's image for diffing.
   ```bash
   ffmpeg -i suspicious.mp4 -map 0:v -vsync 0 frame_%05d.png
   ffmpeg -i suspicious.mp4 -map 0:a -ac 1 -ar 44100 audio.wav
   ```
3. Look for LSB in raw video samples.
   ```bash
   ffmpeg -i suspicious.mp4 -f rawvideo -pix_fmt rgb24 raw.rgb
   python3 -c "
   import numpy as np,sys
   x=np.fromfile(sys.argv[1],dtype=np.uint8).reshape(-1,3)
   sys.stdout.buffer.write(np.packbits((x[:,0]&1)))
   " raw.rgb > rgb_lsb.bin
   ```

## Text Stego

### Zero-Width and Invisible Characters

**When to use:** Text renders normally but a copy/paste, diff, or encoding reveals anomalies; or a flag is split across a long document.

Actions:

1. Count invisible codepoints.
   ```bash
   python3 -c "
   import sys,unicodedata
   s=open(sys.argv[1],encoding='utf-8').read()
   for ch in s:
       if unicodedata.category(ch)=='Cf' or ord(ch) in (0x200b,0x200c,0x200d,0xfeff,0x2060):
           print(hex(ord(ch)), unicodedata.name(ch,'?'))
   " notes.txt
   ```
2. Extract the invisible sequence as bits (ZWSP=0, ZWNJ=1, or the reverse — try both).
   ```bash
   python3 -c "
   import sys
   s=open(sys.argv[1],encoding='utf-8').read()
   bits=''.join('1' if c=='‌' else '0' for c in s if c in '‌‍﻿')
   print(bytes(int(bits[i:i+8],2) for i in range(0,len(bits)//8*8,8)).decode('latin1'))
   " notes.txt
   ```
3. Strip invisibles and compare against the visible remainder (data may hide in the *removed* characters).
   ```bash
   sed 's/[\x{200b}\x{200c}\x{200d}\x{feff}]//g' notes.txt > clean.txt
   ```

### Homoglyph and Confusable Substitution

**When to use:** A URL/hostname/password looks right but resolves elsewhere; mixed-script identifiers.

Actions:

1. List non-ASCII characters with codepoints and names.
   ```bash
   python3 -c "
   import sys,unicodedata
   for i,c in enumerate(open(sys.argv[1],encoding='utf-8').read()):
       if ord(c)>127: print(i,hex(ord(c)),unicodedata.name(c,'?'))
   " payload.txt
   ```
2. Detect mixed-script confusables (Latin + Cyrillic/Greek in one token).
   ```bash
   python3 -c "
   import sys,unicodedata,re
   def script(c):
       n=unicodedata.name(c,'')
       for s in ('LATIN','CYRILLIC','GREEK','ARMENIAN','FULLWIDTH'):
           if s in n: return s
       return 'OTHER'
   for w in re.findall(r'[^\W\d_]+',open(sys.argv[1],encoding='utf-8').read()):
       s={script(c) for c in w}
       if len(s)>1 and 'OTHER' not in s: print(w,s)
   " payload.txt
   ```
3. Compare normalized forms (NFKC) to spot look-alike substitutions.
   ```bash
   python3 -c "
   import sys,unicodedata
   s=open(sys.argv[1],encoding='utf-8').read()
   for a,b in zip(s,unicodedata.normalize('NFKC',s)):
       if a!=b: print(repr(a),hex(ord(a)),'->',repr(b))
   " payload.txt
   ```

### Whitespace and Character-Encoding Tricks

**When to use:** Source code, Markdown, or JSON where leading spaces, tabs, or trailing spaces encode bits.

Actions:

1. Render whitespace explicitly.
   ```bash
   cat -A suspicious.txt | head -40
   ```
2. Map leading-space depth or tab/no-tab to bits.
   ```bash
   python3 -c "
   import sys
   bits=[]
   for line in open(sys.argv[1],encoding='utf-8'):
       if line.strip(): bits.append('1' if line.startswith('\t') else '0')
   b=''.join(bits); print(bytes(int(b[i:i+8],2) for i in range(0,len(b)//8*8,8)))
   " code.txt
   ```
3. Trailing-space encoding (2 spaces = 1, 1 space = 0).
   ```bash
   python3 -c "
   import sys
   bits=[]
   for line in open(sys.argv[1],encoding='utf-8'):
       if line.strip(): bits.append('1' if line.rstrip('\n').endswith('  ') else '0')
   b=''.join(bits); print(bytes(int(b[i:i+8],2) for i in range(0,len(b)//8*8,8)))
   " notes.md
   ```
4. Non-printable byte patterns in a text file (terminal escape sequences, high bytes).
   ```bash
   xxd suspicious.txt | head -30
   ```

## Documents

### PDF Internal Structure

**When to use:** PDF where the visible page is a decoy; embedded files, JavaScript, annotations, or object streams.

Preconditions: `poppler-utils` (`pdfinfo`, `pdftotext`, `pdfimages`), `qpdf`, `mutool` (mupdf-tools).

Actions:

1. Inventory the object graph and look for streams/embedded files.
   ```bash
   pdfinfo suspicious.pdf
   qpdf --qdf --object-streams=disable suspicious.pdf expanded.pdf
   strings suspicious.pdf | grep -iE 'EmbeddedFile|JavaScript|/JS|/AA|/OpenAction|/Launch|/URI'
   ```
2. Extract embedded attachments and images.
   ```bash
   pdfdetach -list suspicious.pdf
   pdfdetach -saveall suspicious.pdf
   pdfimages -all suspicious.pdf img
   ```
3. Dump raw content streams and inflate them.
   ```bash
   mutool clean -d suspicious.pdf clean.pdf
   qpdf --show-object=n --filtered-stream-data suspicious.pdf
   ```
4. Check for incremental-update revisions (earlier versions often hide the payload).
   ```bash
   qpdf --show-npages suspicious.pdf
   mutool info suspicious.pdf
   python3 -c "
   import re,sys
   d=open(sys.argv[1],'rb').read()
   print('startxref count:',d.count(b'startxref'),'%%EOF count:',d.count(b'%%EOF'))
   for m in re.finditer(rb'startxref\s+(\d+)',d): print(m.start(),m.group(1))
   " suspicious.pdf
   ```
5. Extract text layer and annotations.
   ```bash
   pdftotext -layout suspicious.pdf out.txt
   pdftotext -bbox-layout suspicious.pdf bbox.xml
   ```
6. Check for hidden text: compare rendered glyphs against extracted text, and inspect white/invisible rendering modes (`3 Tr`).
   ```bash
   qpdf --qdf --object-streams=disable suspicious.pdf e.pdf
   grep -aE "[0-9] Tr|/Font|/OC" e.pdf | head -40
   ```

### Office Documents (OOXML and OLE)

**When to use:** DOCX/XLSX/PPTX or legacy DOC/XLS where content is hidden in the package.

Preconditions: `unzip`, `oletools` (`olevba`, `oledump.py`) for legacy OLE, `libreoffice --headless` for conversion.

Actions:

1. Treat OOXML as a ZIP; list all parts including the ones Office hides.
   ```bash
   unzip -l suspicious.docx
   unzip -o suspicious.docx -d docx_out
   ```
2. Search all parts for the flag/payload and for hidden content markers.
   ```bash
   grep -rInaE 'flag\{|CT_|hidden' docx_out
   grep -rInaE '<w:vanish|<w:webHidden' docx_out/word
   ```
3. Extract legacy OLE streams and VBA.
   ```bash
   olevba suspicious.doc
   oledump.py suspicious.doc
   python3 -c "import olefile;o=olefile.OleFileIO('suspicious.doc');print(o.listdir())"
   ```
4. Inspect embedded objects and OLE packages.
   ```bash
   find docx_out -name 'embeddings' -o -name '*.bin' -o -name '*.oleObject'
   binwalk docx_out/word/embeddings/*
   ```
5. Compare against a clean render to spot invisible/white text.
   ```bash
   libreoffice --headless --convert-to pdf suspicious.docx --outdir out/
   pdftotext out/suspicious.pdf - | head -40
   ```

## Archives, Polyglots, and Marker-Delimited Payloads

**When to use:** A file that opens as an image yet behaves as a script/archive, or a "picture" whose bytes contain a delimited text blob.

Actions:

1. Verify the declared type and hunt for a second valid header.
   ```bash
   file suspicious.png
   binwalk suspicious.png   python3 -c "
   import sys
   d=open(sys.argv[1],'rb').read()
   for sig,name in [(b'PK\x03\x04','zip'),(b'PK\x05\x06','zip-empty'),(b'\x1f\x8b','gzip'),(b'Rar!','rar'),(b'7z\xbc\xaf','7z'),(b'%PDF','pdf'),(b'#!','script'),(b'PK\x03\x04','ole?')]:
       i=d.find(sig)
       if i>0: print(name,'at',i)
   " suspicious.png
   ```
2. Extract a gzip payload hidden after a valid image footer.
   ```bash
   python3 -c "
   import sys,gzip,io
   d=open(sys.argv[1],'rb').read()
   i=d.find(b'\x1f\x8b')
   if i>=0: open('out.gz','wb').write(d[i:]); print('gzip at',i)
   "
   gunzip -f out.gz 2>/dev/null && file out
   ```
3. Extract marker-delimited payloads (common in GIF/PNG carriers).
   ```bash
   python3 -c "
   import sys,re
   d=open(sys.argv[1],'rb').read()
   for m in re.finditer(rb'[-A-Z0-9_\`\$\{\}]{8,}',d):
       s=m.group().decode('latin1')
       if any(k in s.lower() for k in ('flag','ctf','payload','secret')): print(m.start(),s)
   " suspicious.gif
   ```
4. Grep raw bytes for flag formats across all candidate carriers.
   ```bash
   grep -aoE '([a-zA-Z0-9_]{2,5})\{[ -~]{4,64}\}' suspicious.* | head
   ```
5. If the file is a shell/Python polyglot, extract the code portion by the header boundary.
   ```bash
   sed -n '/^#!/,$p' suspicious.png | head -40
   ```

## Practical Notes

- **Original-vs-modified diff beats content guessing.** Whenever a pristine copy exists (same upload at another path, an earlier commit, a template file), XOR or byte-diff it against the challenge file; LSB changes are otherwise invisible to strings/binwalk.
  ```bash
  cmp -l original.png suspicious.png | head
  python3 -c "
  a=open('original.png','rb').read(); b=open('suspicious.png','rb').read()
  print([ (i,a[i],b[i]) for i in range(min(len(a),len(b))) if a[i]!=b[i] ][:40])
  "
  ```
- **Order of operations:** container → metadata → carving → LSB/spectrogram → format-specific. Every failed extraction should advance to the next branch rather than re-running the same tool with new guesses.
- **Password hints:** check EXIF comments, filenames, PDF metadata, and stego tool defaults (empty passphrase) before wordlists.
- **Interactive tools:** `steghide info`, `zsteg -a`, and Audacity spectrogram views often reveal interactive prompts that a headless pass misses.
