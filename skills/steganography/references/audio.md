# Audio Steganography Field Playbook

## Scope and triage

Audio hiding rarely survives a quick metadata look. Establish the container first, then decide which decoder family applies.

| Step | Command | What it tells you |
|---|---|---|
| Identify codec/container | `file audio` | True codec vs. renamed container; PCM WAV vs. compressed MP3/AAC/FLAC |
| Full decode (mandatory) | `ffmpeg -v info -i audio -f null -` | Truncated files, odd sample rate/channel layout, decode errors at specific timestamps |
| Bitrate sanity | `ffmpeg -i audio -f null - 2>&1 \| tail -20` | Suspiciously high/low rate for the content |
| Metadata dump | `ffprobe -hide_banner -v error -show_format -show_streams audio` | Tags, chapters, embedded pictures, comment fields |
| Raw tag scan | `strings -n 6 audio \| head -50` | Payload or hint left in non-metadata chunks |

Preconditions: `ffmpeg`, `ffprobe`, `sox`, `python3` with `numpy`. GUI tools (Sonic Visualiser, Audacity) only if the environment has a display or you can use a remote desktop; `sox` covers spectrograms headless.

Rule of thumb on anomalies:
- Noise-like content with no obvious musical structure → spectrogram and FSK.
- Regular dual-tone beeps, keypad-like clicks → DTMF.
- Loud, full-range audio that looks "normal" → LSB in a PCM WAV.

## Spectrogram inspection

**When to use:** The audio sounds like tones, static, or a chirp; or the file's loudness/character doesn't match its filename. Spectrogram stego shapes energy over time-frequency so it is readable in a plot while remaining plausible to the ear.

**Actions**

1. Render a full spectrogram.
   ```
   sox input.wav -n spectrogram -o spectrogram.png
   ```
   For a wider frequency span or higher resolution, use ffmpeg's showspectrumpic:
   ```
   ffmpeg -i input.wav -lavfi showspectrumpic=s=1920x1080:legend=1 spec.png
   ```
2. If the file is compressed, convert to WAV first — many spectrogram tools mishandle MP3 padding.
   ```
   ffmpeg -i input.mp3 -ar 44100 -ac 1 input.wav
   ```
3. Read the plot for the classic patterns:
   - Text, words, or a sequence of glyphs → direct spectrogram message; transcribe character by character.
   - Alternating single tones at two fixed frequencies → FSK; go to FSK decoding.
   - A continuous sweep or staircase → tone/chirp encoding; try a Morse decoder.
   - Hidden picture/QR-like block → render at higher resolution and crop by frequency band.
4. Crop bands of interest and re-render with a taller image; the vertical axis is frequency, so band-passing narrows the plot.
   ```
   sox input.wav -n spectrogram -o band.png -r -b 2000 -e 4000
   ```
5. Interactive option: open the WAV in Sonic Visualiser and add a "Spectrogram" pane (select the file in the pane list). Audacity's Analyze > Spectrogram is the fallback for filtering before viewing.

**Notes:** Frequency axis is linear in `sox` output and log in some ffmpeg filters — read the axis legend, not the pixel positions.

## FSK / modem decoding

**When to use:** The spectrogram shows alternating mark and space tones (two horizontal lines), often in a noisy band. FSK encodes binary data as one frequency for 1 and another for 0.

**Actions**

1. Estimate the two carrier frequencies and the symbol rate from the spectrogram. Each bit occupies one baud interval; measure the width of a single tone segment.
2. Try standard rates with `minimodem` (FSK modem, works on raw WAV):
   ```
   minimodem -f noise.wav 45
   minimodem -f noise.wav 300
   minimodem -f noise.wav 1200
   minimodem -f noise.wav 2400
   minimodem -f noise.wav 4800
   ```
3. When the output is garbage, adjust the modem mode and polarity:
   ```
   minimodem -f noise.wav --rx-invert 1200
   minimodem -f noise.wav -8 1200
   minimodem -f noise.wav --samplerate 8000 1200
   minimodem -f noise.wav --list-modes
   ```
   `--list-modes` enumerates Bell 103/202, Bell 212A, RTTY, and other FSK/ASK variants; the correct mode changes the bit framing and character set.
4. If the standard baud guesses fail, brute-force a range and grep for printable output:
   ```
   for b in $(seq 50 25 9600); do minimodem -f noise.wav $b 2>/dev/null; done | tr -d '\0' | grep -aoE '[ -~]{6,}'
   ```
5. If the carrier frequencies sit far from the modem's expected bands, shift them with `sox` and retry:
   ```
   sox noise.wav -V out.wav rate -v 8000
   sox noise.wav out.wav spectrogram -o check.png
   ```
6. Alternative decoders if `minimodem` mis-frames the signal: `multimon-ng` (AFSK/AX.25/POCSAG), `fldigi` (built-in FSK modes), or a Python RTTY decoder. RTTY needs mark/space frequency and baud given explicitly.

**Preconditions:** `minimodem` from the `minimodem` package. Input must be 8-bit mono PCM WAV; resample first if the spectrogram suggests a rate other than the modem's default.

## WAV LSB extraction

**When to use:** The carrier file is uncompressed PCM WAV and the payload is hidden in the least significant bits of the samples. Works even when the audio sounds entirely normal, so try it whenever the file is a WAV.

**Actions**

1. Confirm it is really PCM WAV (not a renamed MP3).
   ```
   file input.wav
   ffprobe -v error -show_entries stream=codec_name,sample_rate,channels,bits_per_sample -of default=nw=1 input.wav
   ```
2. Extract 1 bit per sample:
   ```
   python3 WavSteg.py -r -b 1 -s input.wav -o out.bin
   ```
3. Extract 2 bits per sample (try when 1-bit output is noise but the file is large enough):
   ```
   python3 WavSteg.py -r -b 2 -s input.wav -o out.bin
   ```
4. Inspect the result; if it is text, flag or readable, decode:
   ```
   file out.bin
   xxd out.bin | head -20
   strings -n 5 out.bin
   ```
   Common wrappers: `base64 -d`, `openssl enc -d -aes-256-cbc`, `openssl enc -d -aes-256-ecb`, gzip/zlib decompress, ZIP extraction, `binwalk`.
   ```
   binwalk out.bin
   ```
5. No WavSteg available? Do it directly with NumPy — read the raw samples and pull the low bits:
   ```
   python3 - <<'PY'
   import wave, numpy as np
   w = wave.open('input.wav','rb')
   n = w.getnframes(); ch = w.getnchannels(); sw = w.getsampwidth()
   raw = w.readframes(n)
   dt = {1:np.uint8,2:np.uint16,4:np.int32}[sw]
   a = np.frombuffer(raw, dtype='<u2' if sw==2 else '<u1').astype(np.uint64)
   bits = ((a & 1).astype(np.uint8))
   b = np.packbits(bits)
   open('out.bin','wb').write(b.tobytes())
   print('frames',n,'ch',ch,'bytes',len(b))
   PY
   ```
   For 2 bits per sample change `& 1` to `& 3` and pack 2 bits per byte manually.
6. If the payload is fragmented across channels, extract each channel separately and compare (interleaved payloads differ per channel):
   ```
   sox input.wav -c 1 ch1.wav
   sox input.wav -c 2 ch2.wav remix 1,2
   ```

**Preconditions:** WavSteg (ragibson/Steganography toolkit) run as `python3 WavSteg.py`; WAV must be PCM, 8/16/24/32-bit; ch must be a multiple of 8 bits per sample. NumPy path requires 8-bit or 16-bit PCM.

**Limits:** LSB embedding is destroyed by MP3/AAC/FLAC re-encoding or any lossy transcode. If the file is compressed, LSB extraction will return noise — go to spectrogram or metadata instead.

## Metadata and tag payloads

**When to use:** Any file, any format. Metadata hiding is the cheapest to check and often the intended layer.

**Actions**

1. Dump tags and stream metadata:
   ```
   ffprobe -hide_banner -show_format -show_streams -show_chapters -print_format json audio > meta.json
   ```
2. Read common text fields directly (ID3v1 is a fixed 128-byte tail):
   ```
   tail -c 128 audio | strings -n 3
   ```
3. Search the whole file for payload-like strings, base64, hex, and URL markers:
   ```
   strings -n 8 audio | grep -iE 'http|https|flag|ctf|[A-Za-z0-9+/]{40,}={0,2}'
   ```
4. Scan for appended or embedded archives and executables:
   ```
   binwalk audio
   ```
5. Inspect ID3v2 frames individually, including description/comment frames and any picture:
   ```
   id3v2 -l audio
   id3v2 -l -n "COMM" audio
   id3v2 -l -n "TXXX" audio
   ```
6. Recover picture payloads (often hold a QR code or the real data):
   ```
   id3v2 -l -n "APIC" audio
   ```
7. If tags hold base64 or a hex blob, decode it:
   ```
   echo 'BASE64_BLOB' | base64 -d > payload.bin
   file payload.bin
   ```

**Preconditions:** `id3v2` (id3v2 package) for ID3 frames; `binwalk` for carving. ffprobe works for any container.

## DTMF / dial tone decoding

**When to use:** The audio contains keypad-like tones, or repeating pairs of one low frequency (697/770/852/941 Hz) and one high frequency (1209/1336/1477/1633 Hz). Regular dual-frequency beeps are a strong signal.

**Actions**

1. Confirm dual-tone structure on the spectrogram: each event should show exactly two stable horizontal lines, one in the low group and one in the high group.
   ```
   sox input.wav -n spectrogram -o dtmf.png
   ```
2. Decode offline with a local decoder:
   ```
   python3 dtmf-decoder.py input.wav
   ```
   (`ribt/dtmf-decoder` — accepts WAV, prints the decoded keypad sequence.)
3. Browser-based alternative if no local tooling: load the file in a DTMF detection page in a headless-capable browser or via a remote desktop.
4. Manual fallback — measure the two line frequencies per event and map to the keypad grid:
   | | 1209 | 1336 | 1477 | 1633 |
   |---|---|---|---|---|
   | 697 | 1 | 2 | 3 | A |
   | 770 | 4 | 5 | 6 | B |
   | 852 | 7 | 8 | 9 | C |
   | 941 | * | 0 | # | D |
5. Extract only the tone region before decoding (remove music/voice):
   ```
   sox input.wav tone.wav silence 1 1 0.5 1 : newfile : restart
   ffmpeg -i input.wav -af "highpass=f=600,lowpass=f=3500" -ar 8000 tone.wav
   ```
6. If the tones are frequency-shifted or sped up, resample and retry:
   ```
   sox input.wav -r 8000 tone8k.wav
   ```

**Preconditions:** decoder must support the file's sample rate; resample to 8 kHz mono if partial results appear. DTMF events must be at least ~40 ms each to decode reliably.

## Codec-side and other hiding families

**When to use:** Plain-text, LSB, FSK, and DTMF all fail but the file is suspicious. The payload may live in a codec-specific field, phase, echoes, or spread spectrum.

**Actions**

1. Enumerate all writable tags for the container and check for gaps between frames:
   ```
   id3v2 -l audio
   metaflac --list audio
   ogginfo audio
   ffprobe -v error -show_entries format_tags -of json audio
   ```
2. For FLAC, check padding and seektable anomalies, then re-emit without metadata:
   ```
   metaflac --list --block-type=PADDING audio
   metaflac --remove-all-tags --export-tags-to=- audio
   ```
3. Phase-coding: compare channels in the complex plane; a phase-coded signal shows up as a rotating phasor or non-zero phase difference:
   ```
   sox input.wav -c 2 -n stat -c 2
   sox input.wav -n remix 1,2 stat
   ```
4. Echo hiding: look for a decaying copy of the signal at a fixed delay.
   ```
   sox input.wav -n stat -c 2
   sox input.wav echo.wav delay 0.01 echo 0.8
   sox input.wav echo.wav remix - echo.wav stat
   ```
5. Spread-spectrum embedding: flat, noise-like spectrum with no structure — look for a low-rate embedded channel by decimating and filtering:
   ```
   ffmpeg -i input.wav -af "lowpass=f=1000,vol=6" ss.wav
   ```
6. DeepSound (Jpinsoft/DeepSound) — run its extractors against the container:
   ```
   DeepSound -g audio
   ```
   (Windows build or the Linux release from the official repository; also used for neural steganography where LSB/FSK tools fail.)
7. Look for a second file appended after the audio data:
   ```
   binwalk audio
   dd if=audio of=tail.bin bs=1 skip=<audio_bytes>
   ```

**Preconditions:** DeepSound requires its bundled runtime and supports its own cover-image container format — arbitrary files will not open. Echo/phase analysis needs stereo or multi-channel source.

## Decision order

1. `file` + `ffmpeg -v info -i audio -f null -` — know the codec.
2. `ffprobe` tags + `strings` + `binwalk` — cheapest wins.
3. Spectrogram — decide between text-in-plot, FSK, DTMF.
4. FSK or DTMF decoder depending on the plot.
5. LSB — only for PCM WAV; convert with `ffmpeg -i audio -ar 44100 -ac 1 out.wav` first.
6. Codec-specific / DeepSound / phase / echo — last resort.

## Command cheat sheet

```bash
file audio
ffmpeg -v info -i audio -f null -
ffprobe -hide_banner -show_format -show_streams audio
strings -n 8 audio | grep -iE 'flag|http|base64'
binwalk audio
id3v2 -l audio
sox input.wav -n spectrogram -o spec.png
ffmpeg -i input.wav -lavfi showspectrumpic=s=1920x1080:legend=1 spec.png
minimodem -f input.wav 1200
minimodem -f input.wav --rx-invert 1200
python3 WavSteg.py -r -b 1 -s input.wav -o out.bin
python3 WavSteg.py -r -b 2 -s input.wav -o out.bin
python3 dtmf-decoder.py input.wav
sox input.wav -c 1 ch1.wav
ffmpeg -i input.wav -ar 8000 -ac 1 mono8k.wav
```
