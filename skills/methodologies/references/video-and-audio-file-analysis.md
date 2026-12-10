# Video and Audio File Analysis — Field Playbook

Operational procedures for triage, metadata extraction, stream separation, steganography, and signal analysis on multimedia evidence. Every procedure states its preconditions.

## Tooling Preconditions

| Tool | Purpose | Install / Verify |
|---|---|---|
| `file` | Type and magic sniffing | `apt install file` — `file --version` |
| `exiftool` | Structured metadata read/write | `apt install libimage-exiftool-perl` — `exiftool -ver` (12.0+) |
| `mediainfo` | Container/stream summary | `apt install mediainfo` — `mediainfo --Version` (21.0+) |
| `ffmpeg` / `ffprobe` | Demux, transcode, frame/filter extraction | `apt install ffmpeg` — `ffmpeg -version` (4.4+; 6.x recommended) |
| `sox` | Audio DSP, spectrogram, raw conversion | `apt install sox` — `sox --version` (14.4+) |
| `binwalk` | Signature scan / carving | `apt install binwalk` — `binwalk --help` |
| `multimon-ng` | DTMF + Morse decoding | `apt install multimon-ng` — `multimon-ng --help` |
| `audacity` | GUI waveform / spectrogram | `apt install audacity` (3.x) |
| `sonic-visualiser` | High-resolution spectrogram | `apt install sonic-visualiser` (3.7+) |
| `wavsteg` | WAV LSB read/write | Ruby ≥ 2.7: `gem install wavsteg` — `wavsteg --help` |
| `zsteg` | LSB scan for PNG/BMP | Ruby ≥ 2.7: `gem install zsteg` — `zsteg --help` |
| `ffmpy` | Scriptable FFmpeg wrapper | `pip install ffmpy` (Python ≥ 3.9) |
| `foremost` | Carve by signature | `apt install foremost` |

Working directory convention: copy the original to a read-only evidence path and operate on a working copy.

```bash
mkdir -p work/exfil
cp evidence/sample.mp4 work/sample.mp4
chmod 444 work/sample.mp4
```

## Symptom-to-Technique Triage

| Observed | Jump to |
|---|---|
| Unknown/lying extension | File Type Confirmation and Magic Sniffing |
| "Nothing" plays but file is large | Embedded Object Carving, Appended-Data Forensics |
| Hidden message expected in text/fields | Metadata Extraction and Field Inspection |
| Message may be in sound/picture | Spectrogram Analysis, LSB Extraction |
| Audio has clicks/beeps | DTMF Decoding, Morse Code Decoding |
| Message in a video frame | Frame Extraction and Image Diffing |
| Separate language/metadata tracks | Stream Demultiplexing, Subtitle and Track Extraction |

## File Type Confirmation and Magic Sniffing

**When to use:** Always, as step 0 — before any other procedure, to establish the real container type.

Preconditions: `file` and `exiftool` installed; original preserved.

1. Confirm the declared extension matches the magic bytes.
2. Cross-check with a second parser (`exiftool` and `mediainfo` must agree).
3. Scan for embedded object signatures inside the container.

```bash
file work/sample.mp4
xxd -l 64 work/sample.mp4
exiftool -FileType -FileTypeExtension work/sample.mp4
mediainfo work/sample.mp4
```

4. Enumerate every embedded signature and offset.

```bash
binwalk work/sample.mp4
```

5. If the file is a script, archive, or image rather than media, do not proceed with audio tooling — re-triage with `binwalk` carving or the appropriate type's playbook.

## Metadata Extraction and Field Inspection

**When to use:** The challenge hint references "metadata", "description", "comment", "artist", "title", or the file opens with no visible content.

Preconditions: `exiftool` 12.0+; `mediainfo` 21.0+.

1. Dump every metadata group, including duplicated and unknown tags.

```bash
exiftool -a -u -g1 work/sample.mp4
```

2. Isolate the free-text-bearing fields most often used for hidden messages.

```bash
exiftool -s -Title -Comment -Description -Artist -Author -Creator -Producer -Publisher -Copyright -Software -EncodedBy -Subject -Keywords -Synopsis -Genre -Album -XMP -IPTC work/sample.mp4
```

3. Search all metadata for base64, hex, URLs, and flag-like tokens.

```bash
exiftool -a -u -g1 work/sample.mp4 | grep -Ei 'flag|[a-z0-9+/]{24,}={0,2}|(https?://)|([0-9a-f]{16,})'
```

4. Read container-level fields (duration, size, encoder, handler descriptions).

```bash
mediainfo --Details=1 work/sample.mp4
```

5. Inspect `mediainfo` XML output when a field name is ambiguous.

```bash
mediainfo --Output=XML work/sample.mp4
```

6. If a tag holds a value that is itself an encoded payload, decode it:

```bash
echo "$VALUE" | base64 -d
echo "$VALUE" | xxd -r -p
```

7. Record metadata into a working file before stripping, so the evidence is not lost.

```bash
exiftool -a -u -g1 work/sample.mp4 > work/meta.txt
```

## Stream Demultiplexing

**When to use:** The container holds both audio and video, multiple audio tracks, or an unexpected stream type; the visible content is clean but a second stream is not.

Preconditions: `ffprobe`/`ffmpeg` 4.4+.

1. List every stream with its index and codec.

```bash
ffprobe -v error -show_entries stream=index,codec_type,codec_name,channels,sample_rate,width,height,duration:stream_tags=language,title -of default=noprint_wrappers=0 work/sample.mp4
```

2. List container format and tags.

```bash
ffprobe -v error -show_format -of json work/sample.mp4
```

3. Extract each audio stream to lossless WAV, one command per stream index.

```bash
ffmpeg -v error -i work/sample.mp4 -map 0:a:0 -c:a pcm_s16le -ar 44100 -ac 1 work/audio0.wav
ffmpeg -v error -i work/sample.mp4 -map 0:a:1 -c:a pcm_s16le -ar 44100 -ac 1 work/audio1.wav
```

4. Extract video only, stream-copy (no re-encode, no generation loss).

```bash
ffmpeg -v error -i work/sample.mp4 -map 0:v:0 -c copy work/video_only.mp4
```

5. Extract a single track to a raw container for byte-level inspection.

```bash
ffmpeg -v error -i work/sample.mp4 -map 0:a:0 -c copy work/audio_raw.m4a
```

6. Verify each extracted file independently.

```bash
ffprobe -v error -show_streams work/audio0.wav | grep -E 'codec_name|sample_rate|channels|duration'
```

## Spectrogram Analysis

**When to use:** The audio plays as music, noise, or silence but a message is expected; or the challenge mentions "spectrogram", "text in audio", "hidden image in sound".

Preconditions: `sox` 14.4+ or `ffmpeg` 4.4+ (both produce equivalent output); GUI equivalents need `audacity` 3.x / `sonic-visualiser` 3.7+.

1. Render a full-file spectrogram immediately.

```bash
sox work/audio0.wav -n spectrogram -o work/spec_full.png
```

```bash
ffmpeg -v error -i work/audio0.wav -lavfi showspectrumpic=s=1920x1080:legend=1:scale=log work/spec_full.png
```

2. If the image is unreadable at full width, upscale and boost contrast, then re-render.

```bash
ffmpeg -v error -i work/audio0.wav -lavfi "showspectrumpic=s=3840x2160:legend=1:scale=log:stop=12000" work/spec_hi.png
```

3. Zoom into a time window (seconds) where the anomaly lies.

```bash
sox work/audio0.wav -n trim 30 60 spectrogram -o work/spec_30_60.png
```

```bash
ffmpeg -v error -ss 30 -t 30 -i work/audio0.wav -lavfi showspectrumpic=s=1920x1080:legend=1 work/spec_30_60.png
```

4. Widen the frequency range to catch low-frequency text.

```bash
ffmpeg -v error -i work/audio0.wav -lavfi showspectrumpic=s=1920x1080:legend=1:stop=4000 work/spec_low.png
```

5. Read the spectrogram image for rendered words, and inspect for a high-frequency (18–20 kHz) whistle channel.

```bash
ffmpeg -v error -i work/audio0.wav -lavfi highpass=f=16000,showspectrumpic=s=1920x1080:legend=1 work/spec_hf.png
```

6. Alternative high-band extraction: filter then view in any player.

```bash
ffmpeg -v error -i work/audio0.wav -af "highpass=f=15000" work/hf.wav
```

7. In Audacity: open the WAV, switch the bottom pane to **Spectrogram**, zoom to 4000–20000 Hz, and use *Select > Selection Properties* to export the zoomed view as PNG.
8. In Sonic Visualiser: open the WAV, add the **Spectrogram** pane, set FFT size to 4096–16384, and switch the scaling to **Decibel (dB)** with a +60 dB gain.

## Audio Manipulation

**When to use:** The message is spoken too fast, reversed, pitch-shifted, or buried under noise; or the carrier must be isolated from a mix.

Preconditions: `sox` 14.4+; `ffmpeg` 4.4+.

1. Slow the track (each factor of 2 halves tempo; keep under 0.5 before artifacts dominate).

```bash
sox work/audio0.wav work/slow.wav tempo 0.5
```

```bash
ffmpeg -v error -i work/audio0.wav -filter:a "atempo=0.5" work/slow.wav
```

2. Reverse the track.

```bash
sox work/audio0.wav work/rev.wav reverse
```

3. Reverse a reversed/suspect segment only.

```bash
sox work/audio0.wav work/seg.wav trim 12 20 reverse
```

4. Split and reverse multiple short segments in a loop, then concatenate.

```bash
for i in 0 5 10 15 20; do sox work/audio0.wav "work/part_$i.wav" trim $i 5 reverse; done
sox work/part_*.wav work/rev_seg.wav
```

5. Reduce speed without changing pitch (resample) to make speech intelligible.

```bash
sox work/audio0.wav work/slow_clean.wav tempo 0.5 rate 44100
```

6. Convert to mono or to a single channel to separate duplicated tracks.

```bash
sox work/audio0.wav -c 1 work/mono.wav
sox work/audio0.wav -c 1 work/left.wav remix 1
sox work/audio0.wav -c 1 work/right.wav remix 2
```

7. Strip noise (works best on tonal sources; harmful on speech).

```bash
sox work/audio0.wav work/denoise.wav noiserate
```

8. Normalize amplitude and export 8-bit mono when a tool requires it.

```bash
sox work/audio0.wav -b 8 -c 1 work/8bit_mono.wav gain -n
```

9. Extract the raw PCM stream for external DSP.

```bash
sox work/audio0.wav -t raw -e signed -b 16 -r 44100 -c 1 work/raw.pcm
```

## LSB Extraction

**When to use:** The audio is pure tone/noise, the spectrogram is blank, and the file has suspiciously large size or hidden strings are expected in the sample data.

Preconditions: `wavsteg` (Ruby ≥ 2.7) for WAV; `zsteg` (Ruby ≥ 2.7) for PNG/BMP; Python ≥ 3.9 for custom extraction.

1. Confirm the WAV is 8- or 16-bit PCM (LSB stego requires uncompressed PCM).

```bash
ffprobe -v error -show_entries stream=codec_name,codec_tag_string,sample_fmt,bits_per_sample,channels -of default work/audio0.wav
```

2. Extract with `wavsteg` (read mode, all channels).

```bash
wavsteg -r -i work/audio0.wav -o work/lsb_out.bin
```

3. Inspect the recovered payload and detect its encoding.

```bash
file work/lsb_out.bin
strings -n 6 work/lsb_out.bin | head -50
xxd work/lsb_out.bin | head -20
```

4. If the output is base64 or hex, decode it.

```bash
base64 -d work/lsb_out.bin > work/decoded.bin 2>/dev/null || xxd -r -p work/lsb_out.bin > work/decoded.bin
```

5. Try the opposite bit order / MSB-first packing manually.

```bash
python3 - <<'PY'
import wave
with wave.open('work/audio0.wav','rb') as w:
    nch, sw, n = w.getnchannels(), w.getsampwidth(), w.getnframes()
    raw = w.readframes(n)
stride = sw
for lsb_first in (True, False):
    bits = [ (raw[i] & 1) for i in range(0, len(raw)-sw+1, stride) ]
    if not lsb_first:
        bits = bits[::-1]
    out = bytearray()
    for i in range(0, len(bits)-7, 8):
        b = 0
        for bit in bits[i:i+8]:
            b = (b << 1) | bit
        out.append(b)
    open(f'work/lsb_{"lsb" if lsb_first else "msb"}.bin','wb').write(bytes(out))
PY
strings -n 6 work/lsb_lsb.bin work/lsb_msb.bin
```

6. Scan a PNG/BMP extracted from the media for LSB payloads.

```bash
zsteg -a work/extracted.png
zsteg --all work/extracted.png | grep -Ei 'flag|key|secret|password'
```

7. Write a candidate payload back into a WAV (only when the task asks for it).

```bash
wavsteg -w -i work/audio0.wav -o work/stego.wav work/lsb_out.bin
```

## DTMF Decoding

**When to use:** The audio contains evenly spaced dial tones, or the challenge mentions "phone", "dial", "touch-tone", "DTMF", or keypad beeps.

Preconditions: `multimon-ng` installed; 8 kHz–22.05 kHz mono audio; sample rate compatible with `sox` raw output (multimon-ng expects 22050 Hz by default — resample to match).

1. Confirm DTMF-like tones in the spectrogram (distinct paired frequencies, ~100 ms each).

```bash
ffmpeg -v error -i work/audio0.wav -lavfi showspectrumpic=s=1920x1080:legend=1 work/dtmf_spec.png
```

2. Resample to the decoder's expected rate and pipe raw PCM in.

```bash
sox work/audio0.wav -t raw -e signed -b 16 -r 22050 -c 1 - | multimon-ng -a DTMF -
```

3. If output is empty, retry at 44100 Hz and with the raw variant the build expects.

```bash
sox work/audio0.wav -t raw -e signed -b 16 -r 44100 -c 1 - | multimon-ng -a DTMF -
```

4. Capture the digit string to a file and validate length/checksum.

```bash
sox work/audio0.wav -t raw -e signed -b 16 -r 22050 -c 1 - | multimon-ng -a DTMF - | tee work/dtmf.txt
```

5. Decode an embedded dial sequence as ASCII (DTMF `1`–`9`, `0` map to `A`–`Z` per keypad: `1`=A … `9`=Z, `0`=space).

```bash
python3 - <<'PY'
digits = open('work/dtmf.txt').read()
table = {**{str(i): chr(ord('A')+i-1) for i in range(1,10)}, '0':' '}
print(''.join(table.get(c,'') for c in digits if c in table))
PY
```

## Morse Code Decoding

**When to use:** The audio contains long/short beeps, or the challenge mentions "morse", "SOS", or "dot and dash".

Preconditions: `multimon-ng` installed; clean single tone track.

1. Render the spectrogram to visually classify the pattern if decoding fails.

```bash
sox work/audio0.wav -n spectrogram -o work/morse_spec.png
```

2. Isolate the tone band if a background track is present.

```bash
ffmpeg -v error -i work/audio0.wav -af "bandpass=f=1000:width=200,volume=6" work/morse_clean.wav
```

3. Decode.

```bash
sox work/morse_clean.wav -t raw -e signed -b 16 -r 22050 -c 1 - | multimon-ng -a MORSE -
```

4. Fallback: manual dot/dash measurement, then decode.

```bash
sox work/morse_clean.wav -n stat 2>&1 | head -20
```

```bash
python3 - <<'PY'
import wave, numpy as np
with wave.open('work/morse_clean.wav','rb') as w:
    sr = w.getframerate()
    data = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
win = int(sr * 0.02)
env = np.convolve(np.abs(data.astype(float)), np.ones(win)/win, mode='same')
on = env > (env.max() * 0.35)
edges = np.diff(on.astype(int))
starts = np.where(edges == 1)[0]
ends = np.where(edges == -1)[0]
if len(ends) and on[0]: ends = np.append(ends, len(on))
lens = [(e - s) / sr for s, e in zip(starts, ends)]
unit = min([l for l in lens if l > 0.03] or [0.06])
morse = {'.-':'A','-...':'B','-.-.':'C','-..':'D','.':'E','..-.':'F','--.':'G','....':'H','..':'I','.---':'J','-.-':'K','.-..':'L','--..':'M','-.':'N','---':'O','.--.':'P','--.-':'Q','.-.':'R','...':'S','-':'T','..-':'U','...-':'V','.--':'W','-..-':'X','-.--':'Y','--..-':'Z','-----':'0','.----':'1','..---':'2','...--':'3','....-':'4','.....':'5','-....':'6','--...':'7','---..':'8','----.':'9','.-.-.-':'.','--..--':','}
out, cur = '', ''
for l in lens:
    if l > 0.01:
        cur += '-' if l > unit * 1.8 else '.'
    else:
        out += morse.get(cur, '') + ' '
        cur = ''
print(out.strip())
PY
```

5. Handle the standard 7-element gap (letter) vs 3-element gap (word) by noting the number of consecutive off-tones when reading the plot.

## Frame Extraction and Image Diffing

**When to use:** The message is rendered visually — a single-frame text overlay, a QR code, or an image that appears for one frame.

Preconditions: `ffmpeg` 4.4+.

1. Inspect frame count, resolution, and frame rate.

```bash
ffprobe -v error -select_streams v:0 -show_entries stream=nb_frames,r_frame_rate,width,height,duration -of default work/sample.mp4
```

2. Extract every frame as PNG (use only when the frame count is small).

```bash
ffmpeg -v error -i work/sample.mp4 -vsync 0 work/frames/f_%05d.png
```

3. Extract a single frame by index.

```bash
ffmpeg -v error -i work/sample.mp4 -vf "select='eq(n,100)'" -vsync 0 -frames:v 1 work/frame100.png
```

4. Extract a frame by timestamp.

```bash
ffmpeg -v error -ss 00:00:12.500 -i work/sample.mp4 -frames:v 1 work/frame_t.png
```

5. Detect the visually distinct frame by hashing each extracted frame.

```bash
for f in work/frames/*.png; do md5sum "$f"; done | sort | uniq -w 32 -D | head
```

6. Diff consecutive frames to isolate a transient overlay.

```bash
ffmpeg -v error -i work/sample.mp4 -vf "select='gt(scene,0.02)',showinfo" -vsync 0 work/scene_%05d.png
```

7. Enlarge the candidate frame for OCR or manual reading.

```bash
ffmpeg -v error -i work/frame100.png -vf "scale=3840:-1:flags=lanczos" work/frame100_big.png
```

8. For a steganographic video frame, run LSB scanning on the extracted PNG.

```bash
zsteg -a work/frame100_big.png
```

## Subtitle and Track Extraction

**When to use:** The container is Matroska/MP4 with multiple text or timed-metadata tracks, or the payload sits in a subtitle stream.

Preconditions: `ffmpeg` 4.4+; `mkvtoolnix` (`apt install mkvtoolnix`) for direct Matroska extraction.

1. List all tracks and their types.

```bash
ffprobe -v error -show_entries stream=index,codec_type,codec_name:stream_tags=language,title -of default work/sample.mkv
```

2. Extract a subtitle track to SRT and read it.

```bash
ffmpeg -v error -i work/sample.mkv -map 0:s:0 work/sub0.srt
cat work/sub0.srt
```

3. Extract every subtitle track in one pass.

```bash
ffmpeg -v error -i work/sample.mkv -map 0:s -c:s srt work/sub%03d.srt
```

4. Extract attachment tracks (often used to smuggle files).

```bash
ffmpeg -v error -i work/sample.mkv -map 0 -c copy work/all.mkv
mkvextract tracks work/all.mkv 0:work/att0.bin
```

5. Dump Matroska container tags.

```bash
mkvinfo work/sample.mkv
```

## Embedded Object Carving

**When to use:** The file is far larger than its visible content warrants, or an archive/image was embedded inside the media container.

Preconditions: `binwalk` installed; `foremost` for signature-based carving.

1. Scan and list embedded signatures with offsets.

```bash
binwalk work/sample.mp4
```

2. Extract embedded files to a directory.

```bash
mkdir -p work/carved
binwalk -e -D work/sample.mp4 -C work/carved
```

3. Carve by extension when binwalk extraction is incomplete.

```bash
foremost -i work/sample.mp4 -o work/foremost -t png,jpg,gif,png,bmp,pdf,zip,7z,tar,gz
ls -R work/foremost
```

4. Verify each carved artifact and re-triage it independently.

```bash
for f in work/carved/*; do echo "== $f"; file "$f"; done
```

## Appended-Data Forensics

**When to use:** The file's tail contains data past the last container atom, or `file` reports "data" after the media payload.

Preconditions: `binwalk` and a hex viewer (`xxd`, `hexdump`).

1. Find the offset where the container ends and the appended blob begins.

```bash
binwalk work/sample.mp4
```

2. Inspect the tail bytes.

```bash
xxd work/sample.mp4 | tail -40
```

3. Carve the tail explicitly by offset.

```bash
dd if=work/sample.mp4 of=work/tail.bin bs=1 skip=1048576
file work/tail.bin
xxd work/tail.bin | head
```

4. Search the whole file for flag patterns and long strings.

```bash
strings -n 8 work/sample.mp4 | grep -Ei 'flag|ctf|secret|key|pass|[a-z0-9+/]{32,}={0,2}'
```

5. Compare the last bytes against the canonical container terminator to find the exact boundary.

```bash
python3 - <<'PY'
data = open('work/sample.mp4','rb').read()
for marker in (b'moov', b'mdat', b'\x00\x00\x00\x00', b'IEND'):
    i = data.rfind(marker)
    if i != -1:
        print(marker, 'last at', i)
print('file size', len(data))
PY
```

## Scripted FFmpeg Automation

**When to use:** The task requires batch processing, per-frame analysis, or a repeatable pipeline over a directory of media files.

Preconditions: `ffmpy` installed (`pip install ffmpy`); FFmpeg on `PATH`.

1. Enumerate streams and print them as structured data.

```python
import ffmpy
probe = ffmpy.FFprobe(
    inputs='work/sample.mp4',
    global_options='-v error -show_streams -show_format -of json',
)
import json
info = json.loads(probe.run(stdout=subprocess.PIPE).stdout.decode())
for s in info['streams']:
    print(s['index'], s['codec_type'], s.get('codec_name'), s.get('duration'))
```

2. Transcode/extract with `ffmpy` (note: `ffmpy` requires the `ffmpeg` binary on `PATH`).

```python
import subprocess
import ffmpy
ff = ffmpy.FFmpeg(
    inputs={'work/sample.mp4': None},
    outputs={'work/out.wav': '-map 0:a:0 -c:a pcm_s16le'},
)
ff.run(stdout=subprocess.PIPE, stderr=subprocess.PIPE)
```

3. Batch-render spectrograms for every audio file in a directory.

```bash
mkdir -p work/specs
for f in work/*.wav; do sox "$f" -n spectrogram -o "work/specs/$(basename "${f%.wav}").png"; done
```

4. Batch-extract the first frame of every video.

```bash
for f in work/*.mp4; do ffmpeg -v error -i "$f" -frames:v 1 "work/frames_$(basename "${f%.mp4}").png"; done
```

5. Log every command and its exit status so failures are reproducible.

```bash
set -x
ffmpeg -v error -i work/sample.mp4 -map 0:a:0 -c:a pcm_s16le work/audio0.wav; echo "exit=$?"
```

## Verification Checklist

| Check | Command |
|---|---|
| Extracted audio plays and matches duration | `ffprobe -v error -show_entries format=duration work/audio0.wav` |
| Extracted stream count matches source | `ffprobe -v error -show_entries stream=index work/sample.mp4` vs `work/audio0.wav` |
| Metadata preserved before stripping | `exiftool -a -u -g1 work/sample.mp4 > work/meta.txt` |
| LSB payload decodes to printable text | `strings -n 6 work/lsb_out.bin` |
| Spectrogram rendered non-empty | `identify work/spec_full.png` (ImageMagick) |
| DTMF/Morse output non-empty | `wc -c work/dtmf.txt work/morse.txt` |
| Carved artifacts identified | `for f in work/carved/*; do file "$f"; done` |
| Original evidence unmodified | `sha256sum evidence/sample.mp4` recorded before and after |
