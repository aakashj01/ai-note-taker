// Records the mic in "parts". iOS stops a web app's mic when it goes to the background,
// so every interruption closes the current part (already saved chunk by chunk) and a new
// part starts when the owner comes back. Browser APIs are injected for testing.

const BITRATE = 32000;
const TIMESLICE = 5000;

export function createRecorder({
  getUserMedia, MediaRecorder, wakeLock, doc,
  onChunk, onPartEnd, onInterrupted = () => {}, onError = () => {},
  now = () => Date.now(),
}) {
  let state = 'idle';
  let rec = null, stream = null, part = null, lock = null;
  let seq = 0, pending = [], startedAt = 0, accumulated = 0;

  const partSeconds = () => (accumulated + (state === 'recording' ? now() - startedAt : 0)) / 1000;

  async function acquireLock() {
    try { lock = await wakeLock?.request('screen'); } catch { lock = null; }
  }
  async function releaseLock() {
    const l = lock; lock = null;
    try { await l?.release(); } catch { /* already released */ }
  }

  // `endAt`: when the audio really stopped (the moment the app left the screen, if the mic died
  // while away), so the next part's start time lines up with the recording.
  function finishPart(endAt = null) {
    if (!rec) return Promise.resolve();
    const r = rec;
    return new Promise(resolve => {
      r.onstop = async () => {
        await Promise.allSettled(pending);
        stream?.getTracks().forEach(t => t.stop());
        part.duration = Math.round(partSeconds() * 10) / 10;
        rec = null; stream = null; pending = [];
        onPartEnd({ ...part });
        resolve();
      };
      if (state === 'recording') accumulated += Math.max(0, (endAt ?? now()) - startedAt);
      state = 'stopping';
      r.stop();
    });
  }

  async function interrupt(endAt = null) {
    if (state !== 'recording' && state !== 'paused') return;
    await finishPart(endAt);
    await releaseLock();
    state = 'interrupted';
    onInterrupted();
  }

  // Leaving the screen no longer stops the recording: Safari can keep the mic while locked.
  // On return, if iOS took the mic away meanwhile, close the part where the app left.
  let hiddenAt = null;
  const micDead = () => rec?.state === 'inactive'
    || (stream?.getAudioTracks?.() || []).some(t => t.readyState === 'ended' || t.muted);
  async function onVisibility() {
    if (doc.visibilityState === 'hidden') { if (state === 'recording') hiddenAt = now(); return; }
    const leftAt = hiddenAt; hiddenAt = null;
    if (state !== 'recording' && state !== 'paused') return;
    if (micDead()) return interrupt(leftAt);
    await acquireLock();
  }
  doc.addEventListener('visibilitychange', onVisibility);

  return {
    get state() { return state; },
    get stream() { return rec ? stream : null; },
    get hasWakeLock() { return !!lock; },
    get currentPartId() { return rec ? part.id : null; },
    get currentMimeType() { return rec ? part.mimeType : null; },
    elapsed() { return (part?.startOffset || 0) + (rec ? partSeconds() : part?.duration || 0); },

    async start(meetingTimeOffset) {
      if (state === 'recording' || state === 'paused') return;
      stream = await getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      // A phone call or Siri can grab the mic: treat it like an interruption.
      stream.getAudioTracks?.().forEach(t => {
        t.addEventListener?.('ended', () => interrupt(hiddenAt));
        t.addEventListener?.('mute', () => { if (doc.visibilityState === 'visible') interrupt(); });
      });
      const mimeType = MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : 'audio/webm';
      rec = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: BITRATE });
      part = { id: crypto.randomUUID(), mimeType, startOffset: meetingTimeOffset, duration: 0 };
      seq = 0; pending = []; accumulated = 0;
      const partId = part.id;
      rec.ondataavailable = e => {
        if (!e.data || !e.data.size) return;
        // A failed save (e.g. phone storage full) must not be silent: audio would be lost.
        pending.push(Promise.resolve(onChunk(partId, seq++, e.data)).catch(err => { onError(err); }));
      };
      rec.start(TIMESLICE);
      startedAt = now();
      state = 'recording';
      await acquireLock();
    },

    pause() {
      if (state !== 'recording') return;
      rec.pause();
      accumulated += now() - startedAt;
      state = 'paused';
    },

    resume() {
      if (state !== 'paused') return;
      rec.resume();
      startedAt = now();
      state = 'recording';
    },

    async stop() {
      await finishPart();
      await releaseLock();
      state = 'idle';
    },

    dispose() { doc.removeEventListener('visibilitychange', onVisibility); },
  };
}
