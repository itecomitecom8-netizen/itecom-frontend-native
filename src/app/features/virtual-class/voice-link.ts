/**
 * Canal audio de la prise de parole, relayé par le serveur ITECOM (WebSocket) : son brut PCM 16 bits,
 * 16 kHz, mono (~256 kbit/s), sans codec ni bibliothèque externe : fonctionne partout, iPhone compris.
 * Moins d'une seconde de décalage dans les deux sens.
 */
const RATE = 16000;

export function voiceSocketUrl(classId: number | string, query: Record<string, string>): string {
  const qs = new URLSearchParams(query).toString();
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws/voice/${classId}?${qs}`;
}

export class VoiceLink {
  private ws: WebSocket | null = null;
  private captureCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private ownPlayCtx: AudioContext | null = null;
  private nextTime = 0;
  private closed = false;
  /** Niveau du son reçu (0 à 1), pour l'indicateur « en train de parler ». */
  remoteLevel = 0;

  /**
   * @param url adresse du canal (voiceSocketUrl)
   * @param playCtx contexte audio où jouer le son reçu (celui de la diffusion, pour l'ajouter au cours) ; sinon un contexte à part
   * @param outputs où envoyer le son reçu (haut-parleurs et/ou mélange diffusé) ; par défaut les haut-parleurs
   */
  constructor(private url: string, private playCtx?: AudioContext, private outputs?: AudioNode[]) {}

  /** Ouvre le canal ; resolve quand il est prêt, reject s'il est refusé. */
  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('voice'));
      ws.onclose = () => { this.ws = null; };
      ws.onmessage = e => { if (e.data instanceof ArrayBuffer) this.play(e.data); };
    });
  }

  /** Envoie le micro (déjà obtenu) dans le canal. */
  sendFrom(stream: MediaStream) {
    this.stopSending();
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: RATE });
    } catch {
      ctx = new AudioContext();   // navigateur ancien : rééchantillonné à la main
    }
    this.captureCtx = ctx;
    ctx.resume().catch(() => {});
    this.source = ctx.createMediaStreamSource(stream);
    this.processor = ctx.createScriptProcessor(2048, 1, 1);
    const ratio = ctx.sampleRate / RATE;
    this.processor.onaudioprocess = ev => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      // Connexion trop lente : on ne laisse pas le retard s'accumuler
      if (this.ws.bufferedAmount > 64 * 1024) return;
      const input = ev.inputBuffer.getChannelData(0);
      const n = Math.floor(input.length / ratio);
      const out = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        const v = input[Math.floor(i * ratio)];
        out[i] = Math.max(-1, Math.min(1, v)) * 0x7fff;
      }
      this.ws.send(out.buffer);
    };
    this.source.connect(this.processor);
    // ScriptProcessor ne tourne que relié à une sortie : un gain à zéro, pour ne rien entendre de soi-même
    const silent = ctx.createGain();
    silent.gain.value = 0;
    this.processor.connect(silent).connect(ctx.destination);
  }

  private play(buf: ArrayBuffer) {
    const ctx = this.playCtx || (this.ownPlayCtx ??= new AudioContext());
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const pcm = new Int16Array(buf);
    if (!pcm.length) return;
    const audio = ctx.createBuffer(1, pcm.length, RATE);
    const data = audio.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) {
      data[i] = pcm[i] / 0x8000;
      peak = Math.max(peak, Math.abs(data[i]));
    }
    this.remoteLevel = this.remoteLevel * 0.6 + peak * 0.4;
    const src = ctx.createBufferSource();
    src.buffer = audio;
    for (const out of this.outputs?.length ? this.outputs : [ctx.destination]) src.connect(out);
    // Petite réserve (150 ms) contre les à-coups du réseau ; on rattrape si le retard dépasse 1 s
    const now = ctx.currentTime;
    if (this.nextTime < now + 0.05 || this.nextTime > now + 1) this.nextTime = now + 0.15;
    src.start(this.nextTime);
    this.nextTime += audio.duration;
  }

  private stopSending() {
    if (this.processor) { this.processor.onaudioprocess = null; this.processor.disconnect(); }
    this.source?.disconnect();
    this.captureCtx?.close().catch(() => {});
    this.processor = null;
    this.source = null;
    this.captureCtx = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopSending();
    try { this.ws?.close(); } catch { /* déjà fermé */ }
    this.ws = null;
    this.ownPlayCtx?.close().catch(() => {});
    this.ownPlayCtx = null;
  }
}
