<sub>Console</sub>

# Whispering Lyrics

**Project date** · July 2026

**Working legacy prototype**

Whispering Lyrics is a browser editor for timing lyrics to recorded audio and preparing lyric videos. It uses Next.js, React, Whisper via Transformers.js, and FFmpeg.

![Whispering Lyrics editor](docs/screenshot.png)

## Run locally

Install Node.js 22 or newer and make `ffmpeg` and `ffprobe` available on your `PATH`. You can also set `FFMPEG_PATH` and `FFPROBE_PATH` to point to local binaries.

```sh
npm ci
npm run dev
```

Open [the local editor](http://127.0.0.1:3000/). Add an audio track, paste one lyric per line, and use Whisper to suggest line timings. Adjust them on the timeline, choose a background and style, and export the video. The local server is designed for one person.

Whisper can download model files from Hugging Face on first use. The app processes the audio locally. Google Fonts are disabled by default, so some presets use fallback fonts. To enable remote fonts, copy `.env.example` to `.env.local` and set `NEXT_PUBLIC_ENABLE_GOOGLE_FONTS=true`.

## Project data

The editor saves session information, original filenames, and lyrics in browser site data. Audio and images are stored in `uploads/`, rendered media in `outputs/`, and cached work in `workspace/`. Clear this site's browser storage and remove the files in those folders that you want to discard. Keep these folders and model files out of shared copies of the source.

## Author

AbdulRafay Moeen built Whispering Lyrics using an AI-assisted development workflow.

## License

Free for personal use and testing. Commercial use requires prior written permission. [Console Personal Use License](LICENSE)
