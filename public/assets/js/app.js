/**
 * YouTube to WAV Converter — runs fully on the Cloudflare Worker.
 *
 * 1. /api/resolve finds the audio (Cobalt -> YouTube Innertube -> public Cobalt).
 * 2. The audio is downloaded through /api/stream (8 MB pieces).
 * 3. The browser decodes it and writes the file:
 *      Studio Master (WAV): PCM at the chosen sample rate / bit depth
 *      Fast Download (MP3): 128 kbps, encoded with lamejs (loaded on demand)
 * If a source sends an empty or broken file, the next source is tried.
 */
document.addEventListener('DOMContentLoaded', () => {
    const $ = (id) => document.getElementById(id);
    const urlInput = $('youtubeUrl');
    const pasteBtn = $('pasteBtn');
    const convertBtn = $('convertBtn');
    const qualitySelect = $('quality');
    const bitDepthSelect = $('bitDepth');
    const progressSection = $('progressSection');
    const progressStatus = $('progressStatus');
    const progressPercent = $('progressPercent');
    const progressBar = $('progressBar');
    const pills = [$('stepPill1'), $('stepPill2'), $('stepPill3'), $('stepPill4')];
    const errorAlert = $('errorAlert');
    const successCard = $('successCard');
    const videoThumb = $('videoThumb');
    const videoTitle = $('videoTitle');
    const successMeta = $('successMeta');
    const downloadBtnFast = $('downloadBtnFast');
    const downloadBtnWav = $('downloadBtnWav');
    const fastSizeBadge = $('fastSizeBadge');
    const wavSizeBadge = $('wavSizeBadge');
    const convertAnotherBtn = $('convertAnotherBtn');
    const audioPreviewBox = $('audioPreviewBox');
    const audioPreview = $('audioPreview');

    if (!convertBtn || !urlInput) return;

    const CHUNK = 8 * 1024 * 1024;
    const RATES = { highest: 96000, high: 48000, medium: 44100 };
    let job = null;          // { info, data, decoded: Map(rate -> AudioBuffer) }
    let objectUrls = [];
    let busy = false;

    // ------------------------------------------------------------- UI helpers
    function updateMeter(percent, text) {
        const p = Math.max(0, Math.min(100, Math.round(percent)));
        if (progressPercent) progressPercent.innerText = `${p}%`;
        if (progressBar) progressBar.style.width = `${p}%`;
        if (progressStatus) progressStatus.innerText = text;
    }
    function resetStepPills() { pills.forEach((p) => p && p.classList.remove('active', 'completed')); }
    function setStep(n) {
        pills.forEach((p, i) => {
            if (!p) return;
            p.classList.remove('active', 'completed');
            if (i < n - 1) p.classList.add('completed');
            else if (i === n - 1) p.classList.add('active');
        });
    }
    function showError(msg) { if (errorAlert) { errorAlert.innerText = msg; errorAlert.style.display = 'block'; } }
    function hideError() { if (errorAlert) { errorAlert.style.display = 'none'; errorAlert.innerText = ''; } }
    function setConvertBusy(on) { convertBtn.disabled = on; convertBtn.style.opacity = on ? '0.6' : '1'; }
    function fmtMB(bytes) { return `${(bytes / 1048576).toFixed(1)} MB`; }
    function safeName(t) { return (t || 'youtube_audio').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'youtube_audio'; }
    function revokeAll() { objectUrls.forEach((u) => URL.revokeObjectURL(u)); objectUrls = []; }
    function selectedRate() { return RATES[qualitySelect ? qualitySelect.value : 'high'] || 48000; }
    function selectedBits() { return Number(bitDepthSelect ? bitDepthSelect.value : 16) || 16; }

    // ------------------------------------------------------------- download
    async function download(url, total, onProgress) {
        if (total) {
            const out = new Uint8Array(total);
            let done = 0;
            while (done < total) {
                const end = Math.min(done + CHUNK, total) - 1;
                let res;
                for (let tries = 1; ; tries++) {
                    res = await fetch(url, { headers: { Range: `bytes=${done}-${end}` } });
                    if (res.ok) break;
                    if (tries >= 3) throw new Error(`download failed (HTTP ${res.status})`);
                    await new Promise((r) => setTimeout(r, 800 * tries));
                }
                const buf = new Uint8Array(await res.arrayBuffer());
                if (!buf.length) throw new Error('download stalled');
                if (res.status === 200 && done === 0 && buf.length >= total) return buf.buffer;
                out.set(buf.subarray(0, total - done), done);
                done += buf.length;
                onProgress(done / total, done, total);
            }
            return out.buffer;
        }
        const res = await fetch(url);
        if (!res.ok) {
            let msg = `HTTP ${res.status}`;
            try { msg = (await res.json()).error || msg; } catch {}
            throw new Error(msg);
        }
        const len = Number(res.headers.get('Content-Length')) || 0;
        const reader = res.body.getReader();
        const parts = [];
        let got = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(value);
            got += value.length;
            onProgress(len ? got / len : null, got, len);
        }
        const out = new Uint8Array(got);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out.buffer;
    }

    // Public Cobalt servers stream WAV with "unknown" sizes (0xFFFFFFFF). Fix them.
    function fixWavHeader(buffer) {
        const v = new DataView(buffer);
        const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
        if (buffer.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
        v.setUint32(4, buffer.byteLength - 8, true);
        let o = 12;
        while (o + 8 <= buffer.byteLength) {
            const id = tag(o);
            const size = v.getUint32(o + 4, true);
            if (id === 'data') {
                let dataSize = buffer.byteLength - o - 8;
                const align = v.getUint16(32, true) || 1;
                dataSize -= dataSize % align;
                v.setUint32(o + 4, dataSize, true);
                return buffer;
            }
            o += 8 + size + (size & 1);
        }
        return null;
    }

    async function decodeAt(rate) {
        if (job.decoded.has(rate)) return job.decoded.get(rate);
        const ctx = new OfflineAudioContext(2, 1, rate);
        const audio = await ctx.decodeAudioData(job.data.slice(0));
        job.decoded.set(rate, audio);
        return audio;
    }

    // ------------------------------------------------------------- encoders
    function encodeWav(audio, bits) {
        const ch = audio.numberOfChannels;
        const sr = audio.sampleRate;
        const len = audio.length;
        const bytes = bits / 8;
        const isFloat = bits === 32;
        const dataSize = len * ch * bytes;
        const buf = new ArrayBuffer(44 + dataSize);
        const v = new DataView(buf);
        const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
        str(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
        str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, isFloat ? 3 : 1, true); v.setUint16(22, ch, true);
        v.setUint32(24, sr, true); v.setUint32(28, sr * ch * bytes, true); v.setUint16(32, ch * bytes, true); v.setUint16(34, bits, true);
        str(36, 'data'); v.setUint32(40, dataSize, true);
        const chans = Array.from({ length: ch }, (_, c) => audio.getChannelData(c));
        if (bits === 16) {
            const pcm = new Int16Array(buf, 44);
            for (let i = 0, o = 0; i < len; i++) for (let c = 0; c < ch; c++, o++) {
                const s = Math.max(-1, Math.min(1, chans[c][i]));
                pcm[o] = s < 0 ? s * 0x8000 : s * 0x7fff;
            }
        } else if (bits === 24) {
            const u8 = new Uint8Array(buf, 44);
            for (let i = 0, o = 0; i < len; i++) for (let c = 0; c < ch; c++, o += 3) {
                const s = Math.max(-1, Math.min(1, chans[c][i]));
                const x = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
                u8[o] = x & 0xff; u8[o + 1] = (x >> 8) & 0xff; u8[o + 2] = (x >> 16) & 0xff;
            }
        } else {
            const f32 = new Float32Array(buf, 44);
            for (let i = 0, o = 0; i < len; i++) for (let c = 0; c < ch; c++, o++) f32[o] = chans[c][i];
        }
        return new Blob([buf], { type: 'audio/wav' });
    }

    let lamePromise = null;
    function loadLame() {
        if (window.lamejs) return Promise.resolve(window.lamejs);
        if (!lamePromise) {
            lamePromise = new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = '/assets/js/lame.min.js';
                s.onload = () => resolve(window.lamejs);
                s.onerror = () => { lamePromise = null; reject(new Error('MP3 encoder failed to load')); };
                document.head.appendChild(s);
            });
        }
        return lamePromise;
    }

    async function encodeMp3(audio, onProgress) {
        const lame = await loadLame();
        const ch = Math.min(2, audio.numberOfChannels);
        const enc = new lame.Mp3Encoder(ch, audio.sampleRate, 128);
        const toInt16 = (f) => {
            const out = new Int16Array(f.length);
            for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
            return out;
        };
        const left = toInt16(audio.getChannelData(0));
        const right = ch > 1 ? toInt16(audio.getChannelData(1)) : null;
        const parts = [];
        const block = 1152 * 200;
        for (let i = 0; i < left.length; i += block) {
            const l = left.subarray(i, i + block);
            const out = right ? enc.encodeBuffer(l, right.subarray(i, i + block)) : enc.encodeBuffer(l);
            if (out.length) parts.push(new Uint8Array(out));
            onProgress(Math.min(1, (i + block) / left.length));
            await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
        }
        const end = enc.flush();
        if (end.length) parts.push(new Uint8Array(end));
        return new Blob(parts, { type: 'audio/mpeg' });
    }

    function saveBlob(blob, name) {
        const url = URL.createObjectURL(blob);
        objectUrls.push(url);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    function updateSizes() {
        if (!job || !job.duration) return;
        const d = job.duration;
        const fast = d * 128000 / 8;
        const wav = d * selectedRate() * 2 * (selectedBits() / 8);
        if (fastSizeBadge) fastSizeBadge.innerText = fmtMB(fast);
        if (wavSizeBadge) wavSizeBadge.innerText = fmtMB(wav);
        if (successMeta) {
            successMeta.innerHTML = `<span style="color:#34d399; font-weight:700;">⚡ Fast MP3 (${fmtMB(fast)})</span> &bull; <span style="color:#a5b4fc; font-weight:700;">🎚️ Studio WAV (${fmtMB(wav)}, ${selectedRate() / 1000}kHz / ${selectedBits()}-bit)</span> &bull; Ready to Download`;
        }
    }
    if (qualitySelect) qualitySelect.addEventListener('change', updateSizes);
    if (bitDepthSelect) bitDepthSelect.addEventListener('change', updateSizes);

    // ------------------------------------------------------------- convert
    async function convert() {
        const url = urlInput.value.trim();
        if (!url) { showError('Please paste a valid YouTube video URL.'); urlInput.focus(); return; }

        hideError();
        revokeAll();
        job = null;
        if (audioPreview) { audioPreview.pause(); audioPreview.removeAttribute('src'); }
        if (audioPreviewBox) audioPreviewBox.style.display = 'none';
        if (successCard) successCard.style.display = 'none';
        if (progressSection) progressSection.style.display = 'block';
        setConvertBusy(true);
        resetStepPills();

        const skip = [];
        const tried = [];
        try {
            for (let attempt = 1; attempt <= 5; attempt++) {
                setStep(1);
                updateMeter(5, attempt === 1 ? 'Step 1: Fetching video details...' : `Step 1: Trying another server (attempt ${attempt})...`);
                const qs = new URLSearchParams({ url });
                if (skip.length) qs.set('skip', skip.join(','));
                const res = await fetch(`/api/resolve?${qs}`);
                const info = await res.json();
                if (!info.success) {
                    if (res.status === 400) throw new Error('Invalid YouTube link. Please paste a valid YouTube video or Shorts URL.');
                    console.warn('[yt-to-wav] all sources failed', [...tried, ...(info.details || [])]);
                    throw new Error('YouTube is blocking this video right now. Please try again in a minute or try another video.');
                }

                setStep(2);
                updateMeter(15, 'Step 2: Downloading audio stream...');
                let data;
                try {
                    data = await download(info.stream_url, info.contentLength, (f, got) => {
                        updateMeter(15 + (f == null ? Math.min(55, got / 200000) : f * 60), `Step 2: Downloading audio stream... ${fmtMB(got)}`);
                    });
                    if (data.byteLength < 1024) throw new Error('empty file');
                    if (info.isWav && !fixWavHeader(data)) throw new Error('broken WAV');
                } catch (err) {
                    tried.push(`${info.source}: ${err.message}`);
                    if (!info.sourceKey) throw err;
                    skip.push(info.sourceKey);
                    continue;
                }

                setStep(3);
                updateMeter(80, 'Step 3: Decoding audio...');
                job = { info, data, decoded: new Map() };
                let audio;
                try {
                    audio = await decodeAt(selectedRate());
                } catch {
                    tried.push(`${info.source}: could not decode ${info.ext}`);
                    job = null;
                    if (!info.sourceKey) throw new Error(`Your browser can't decode this audio. Please try Chrome or Firefox.`);
                    skip.push(info.sourceKey);
                    continue;
                }
                job.duration = audio.duration;

                setStep(4);
                updateMeter(100, 'Conversion Complete!');
                showResult(info);
                return;
            }
            throw new Error('YouTube is blocking this video right now. Please try again in a minute or try another video.');
        } catch (err) {
            if (progressSection) progressSection.style.display = 'none';
            showError(err.message || 'Could not fetch video audio stream. Please check the URL.');
        } finally {
            setConvertBusy(false);
        }
    }

    function showResult(info) {
        setTimeout(() => {
            if (progressSection) progressSection.style.display = 'none';
            pills[3] && pills[3].classList.replace('active', 'completed');
            if (videoThumb) videoThumb.src = info.thumbnail;
            if (videoTitle) videoTitle.innerText = info.title;
            updateSizes();
            if (audioPreview && audioPreviewBox) {
                const url = URL.createObjectURL(new Blob([job.data], { type: info.mimeType || 'audio/webm' }));
                objectUrls.push(url);
                audioPreview.src = url;
                audioPreviewBox.style.display = 'block';
            }
            if (successCard) {
                successCard.style.display = 'block';
                successCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }, 300);
    }

    // ------------------------------------------------------------- download buttons
    async function runDownload(btn, kind) {
        if (!job || busy) return;
        busy = true;
        const label = btn.querySelector('.dl-action-pill span');
        const original = label ? label.innerText : '';
        const say = (t) => { if (label) label.innerText = t; };
        btn.style.pointerEvents = 'none';
        btn.style.opacity = '0.75';
        try {
            const base = safeName(job.info.title);
            if (kind === 'wav') {
                say('Preparing...');
                await new Promise((r) => setTimeout(r, 30));
                const audio = await decodeAt(selectedRate());
                saveBlob(encodeWav(audio, selectedBits()), `${base}.wav`);
            } else {
                say('Encoding 0%');
                const audio = await decodeAt(job.decoded.has(48000) ? 48000 : 44100);
                const mp3 = await encodeMp3(audio, (f) => say(`Encoding ${Math.round(f * 100)}%`));
                saveBlob(mp3, `${base}.mp3`);
            }
            say('Downloaded ✓');
            setTimeout(() => say(original), 2500);
        } catch (err) {
            say(original);
            showError(`Could not create the file: ${err.message}`);
        } finally {
            busy = false;
            btn.style.pointerEvents = '';
            btn.style.opacity = '';
        }
    }

    if (downloadBtnWav) downloadBtnWav.addEventListener('click', (e) => { e.preventDefault(); runDownload(downloadBtnWav, 'wav'); });
    if (downloadBtnFast) downloadBtnFast.addEventListener('click', (e) => { e.preventDefault(); runDownload(downloadBtnFast, 'mp3'); });

    convertBtn.addEventListener('click', (e) => { e.preventDefault(); if (!convertBtn.disabled) convert(); });
    urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!convertBtn.disabled) convert(); } });

    if (pasteBtn) {
        pasteBtn.addEventListener('click', async () => {
            try {
                const text = await navigator.clipboard.readText();
                if (text) { urlInput.value = text.trim(); urlInput.focus(); }
            } catch {}
        });
    }

    if (convertAnotherBtn) {
        convertAnotherBtn.addEventListener('click', () => {
            urlInput.value = '';
            urlInput.focus();
            urlInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (successCard) successCard.style.display = 'none';
            if (progressSection) progressSection.style.display = 'none';
            if (audioPreview) { audioPreview.pause(); audioPreview.removeAttribute('src'); audioPreview.load(); }
            if (audioPreviewBox) audioPreviewBox.style.display = 'none';
            hideError();
            resetStepPills();
            revokeAll();
            job = null;
        });
    }
});
