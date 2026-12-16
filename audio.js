const encoderURL = new URL('./lame.min.js', document.baseURI).href;
const sampleRate = 44100;
const fadeSamples = Math.round(sampleRate * .005);
let encoderLoad;

function stopTracks(stream) {
  stream?.getTracks().forEach(track => track.stop());
}

// 原生安卓 App 提供的录音桥(降噪管线在原生侧:VOICE_COMMUNICATION 音源 + 高通 + 噪声门)
function nativeBridge() {
  const bridge = window.AndroidBridge;
  return bridge && typeof bridge.startRecording === 'function' && typeof bridge.stopRecording === 'function'
    ? bridge : null;
}

function bytesFromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createRecorder({ onState, onRecording, onError }) {
  let current;
  let status = 'idle';

  function report(state) {
    status = state;
    onState(state);
  }

  function reset(session) {
    clearTimeout(session.timer);
    stopTracks(session.stream);
    if (current === session) {
      current = undefined;
      report('idle');
    }
  }

  async function requestMic(session) {
    report('requesting');
    const bridge = nativeBridge();
    if (bridge) {
      try {
        if (session !== current) return;
        if (!bridge.startRecording()) {
          reset(session);
          onError('无法启动麦克风，请检查是否已允许麦克风权限。');
          return;
        }
        session.native = true;
        session.started = performance.now();
        report('recording');
      } catch {
        if (session !== current) return;
        reset(session);
        onError('无法启动麦克风，请重试。');
      }
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: { ideal: true },
          noiseSuppression: { ideal: true },
          autoGainControl: { ideal: false },
        },
      });
      if (session !== current) {
        stopTracks(stream);
        return;
      }
      session.stream = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      session.recorder = recorder;
      recorder.ondataavailable = ({ data }) => {
        if (data.size) session.chunks.push(data);
      };
      recorder.onerror = () => {
        if (session !== current) return;
        reset(session);
        onError('录音中断，请重新录制。');
      };
      recorder.onstop = () => {
        if (session !== current) return;
        const unexpectedStop = status !== 'stopping';
        reset(session);
        if (unexpectedStop) {
          onError('麦克风已断开，请重新录制。');
          return;
        }
        if (session.discard) return;
        const blob = new Blob(session.chunks, { type: recorder.mimeType || session.chunks[0]?.type });
        if (!blob.size || session.duration < .45) {
          onError('这段太短，请按住再说一次。');
          return;
        }
        onRecording({ ...session.target, blob, duration: session.duration, createdAt: Date.now() });
      };
      recorder.start();
      session.started = performance.now();
      report('recording');
    } catch (error) {
      if (session !== current) return;
      reset(session);
      onError(error.name === 'NotAllowedError'
        ? '请在浏览器设置中允许使用麦克风，再按住录音。'
        : '无法启动麦克风，请检查设备是否可用。');
    }
  }

  return {
    get busy() { return Boolean(current); },
    start(target) {
      if (current) return false;
      if (!nativeBridge() && (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)) {
        onError('请使用支持录音的浏览器，通过 HTTPS 或 localhost 打开。');
        return false;
      }
      const session = { target, chunks: [] };
      current = session;
      session.timer = setTimeout(() => requestMic(session), 160);
      report('pressing');
      return true;
    },
    release(discard = false) {
      const session = current;
      if (!session) return;
      if (status === 'stopping') {
        if (discard) session.discard = true;
        return;
      }
      if (session.started === undefined) {
        reset(session);
        return;
      }
      session.duration = (performance.now() - session.started) / 1000;
      session.discard = discard;
      report('stopping');
      if (session.native) {
        const bridge = nativeBridge();
        window.__vpaNativeStopCallback = (ok, base64) => {
          window.__vpaNativeStopCallback = undefined;
          if (session !== current) return;
          reset(session);
          if (session.discard || !ok) return;
          if (session.duration < .45) {
            onError('这段太短，请按住再说一次。');
            return;
          }
          try {
            const blob = new Blob([bytesFromBase64(base64)], { type: 'audio/wav' });
            onRecording({ ...session.target, blob, duration: session.duration, createdAt: Date.now() });
          } catch {
            onError('录音保存失败，请重试。');
          }
        };
        try {
          bridge.stopRecording(discard);
        } catch {
          window.__vpaNativeStopCallback = undefined;
          reset(session);
          if (!session.discard) onError('这次录音未保存，请重新录制。');
        }
        return;
      }
      try {
        session.recorder.stop();
      } catch {
        reset(session);
        if (!session.discard) onError('这次录音未保存，请重新录制。');
      }
    },
  };
}

function loadMp3Encoder() {
  if (window.lamejs?.Mp3Encoder) return Promise.resolve(window.lamejs.Mp3Encoder);
  if (!encoderLoad) {
    encoderLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timeout = setTimeout(() => finish(false), 6500);
      function finish(loaded) {
        clearTimeout(timeout);
        script.remove();
        if (loaded && window.lamejs?.Mp3Encoder) resolve(window.lamejs.Mp3Encoder);
        else reject(new Error('MP3 编码器未加载'));
      }
      script.crossOrigin = 'anonymous';
      script.src = encoderURL;
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      document.head.append(script);
    }).catch(error => { encoderLoad = undefined; throw error; });
  }
  return encoderLoad;
}

function wavHeader(length) {
  if (length * 2 > 0xffffffff - 36) throw new Error('WAV 文件过大，请分批导出');
  const header = new DataView(new ArrayBuffer(44));
  const tag = (offset, text) => [...text].forEach((char, index) => header.setUint8(offset + index, char.charCodeAt(0)));
  tag(0, 'RIFF');
  header.setUint32(4, 36 + length * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  tag(36, 'data');
  header.setUint32(40, length * 2, true);
  return header.buffer;
}

export async function exportAudio(recordings, format, gapSeconds, onProgress) {
  let encoder;
  if (format === 'mp3') {
    try {
      const Mp3Encoder = await loadMp3Encoder();
      encoder = new Mp3Encoder(1, sampleRate, 128);
    } catch {
      format = 'wav';
    }
  }
  const OfflineContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineContext) throw new Error('当前浏览器无法合并音频');
  const decoder = new OfflineContext(1, 1, sampleRate);
  const pieces = [];
  const chunkSize = encoder ? 1152 : 16384;
  const silence = new Int16Array(Math.round(gapSeconds * sampleRate));
  let length = 0;
  let lastYield = performance.now();

  function append(samples) {
    if (!samples.length) return;
    length += samples.length;
    if (encoder) {
      const bytes = encoder.encodeBuffer(samples);
      if (bytes.length) pieces.push(new Int8Array(bytes));
    } else {
      pieces.push(new Blob([samples]));
    }
  }

  for (let i = 0; i < recordings.length; i++) {
    onProgress(i + 1, recordings.length);
    let buffer;
    try {
      buffer = await decoder.decodeAudioData(await recordings[i].blob.arrayBuffer());
    } catch {
      throw new Error(`无法读取导出顺序中的第 ${i + 1} 条录音`);
    }
    if (i > 0) {
      for (let offset = 0; offset < silence.length; offset += chunkSize) {
        append(silence.subarray(offset, offset + chunkSize));
      }
    }
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel));
    const fadeLength = Math.max(1, Math.min(fadeSamples, Math.floor(buffer.length / 2)));
    for (let offset = 0; offset < buffer.length; offset += chunkSize) {
      const samples = new Int16Array(Math.min(chunkSize, buffer.length - offset));
      for (let sample = 0; sample < samples.length; sample++) {
        const frame = offset + sample;
        let value = 0;
        for (const channel of channels) value += channel[frame];
        const fade = Math.min(1, frame / fadeLength, (buffer.length - 1 - frame) / fadeLength);
        value = Math.max(-1, Math.min(1, value / channels.length)) * fade;
        samples[sample] = value < 0 ? value * 0x8000 : value * 0x7fff;
      }
      append(samples);
      if (performance.now() - lastYield > 50) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
  }
  if (encoder) {
    pieces.push(new Int8Array(encoder.flush()));
    return { blob: new Blob(pieces, { type: 'audio/mpeg' }), format };
  }
  return { blob: new Blob([wavHeader(length), ...pieces], { type: 'audio/wav' }), format };
}

let sendSoundCtx;

// 语音保存后的「咻」声(参考微信发送语音的音效):带通噪声快速上扫,约 0.26s
export function playSendSound() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!sendSoundCtx) sendSoundCtx = new Ctx();
    if (sendSoundCtx.state === 'suspended') sendSoundCtx.resume().catch(() => {});
    const ctx = sendSoundCtx;
    const duration = 0.26;
    const rate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(rate * duration));
    const buffer = ctx.createBuffer(1, length, rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
    const now = ctx.currentTime + 0.01;
    const noise = ctx.createBufferSource();
    noise.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 1.4;
    filter.frequency.setValueAtTime(480, now);
    filter.frequency.exponentialRampToValueAtTime(4200, now + duration * 0.85);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.55, now + 0.055);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + duration + 0.02);
  } catch { /* 音效失败不影响保存 */ }
}
