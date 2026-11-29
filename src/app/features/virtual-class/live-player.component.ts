import { Component, ElementRef, Input, OnChanges, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient, HttpContext } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { SILENT_ERRORS } from '../../core/interceptors/error.interceptor';
import { supportsNativeHls } from '../../core/utils/video-quality';

interface LiveStatus { live: boolean; url: string | null; startedAt: number; }
interface Variant { bandwidth: number; codecs: string; uri: string; name: string; }
interface Segment { seq: number; uri: string; }

/**
 * Cours en direct, diffusé par le serveur ITECOM (Spring + FFmpeg, streaming HLS), lu sans bibliothèque externe :
 * HLS natif du navigateur (Safari, iPhone, Android), sinon un petit lecteur MediaSource qui lit les segments fMP4.
 * La qualité (360p / 720p) suit la vitesse de la connexion, en pleine lecture.
 */
@Component({
  selector: 'app-live-player',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="live-box">
      <video #video playsinline autoplay [muted]="muted || forceMute" class="live-video"></video>

      <div *ngIf="state !== 'playing'" class="live-overlay">
        <ng-container [ngSwitch]="state">
          <div *ngSwitchCase="'waiting'" class="text-center px-3">
            <div class="spinner-border text-light mb-3"></div>
            <div class="fw-semibold">En attente du professeur</div>
            <div class="small opacity-75">Le cours s'affichera ici dès que le professeur lancera la diffusion.</div>
          </div>
          <div *ngSwitchCase="'loading'" class="text-center px-3">
            <div class="spinner-border text-light mb-3"></div>
            <div class="fw-semibold">Chargement du cours en direct…</div>
          </div>
          <div *ngSwitchCase="'ended'" class="text-center px-3">
            <i class="bi bi-pause-circle display-6 d-block mb-2"></i>
            <div class="fw-semibold">La diffusion est interrompue</div>
            <div class="small opacity-75">Elle reprendra ici automatiquement si le professeur la relance.</div>
          </div>
          <div *ngSwitchCase="'error'" class="text-center px-3">
            <i class="bi bi-exclamation-triangle display-6 d-block mb-2"></i>
            <div class="fw-semibold">{{ errorMessage }}</div>
            <button class="btn btn-light btn-sm mt-3" (click)="restart()"><i class="bi bi-arrow-clockwise me-1"></i>Réessayer</button>
          </div>
        </ng-container>
      </div>

      <!-- Le navigateur bloque le son tant qu'on n'a pas touché la page -->
      <button *ngIf="state === 'playing' && !forceMute && (muted || needsTap)" class="btn btn-warning live-unmute shadow" (click)="unmute()">
        <i class="bi bi-volume-up-fill me-1"></i>Touchez pour activer le son
      </button>

      <div *ngIf="state === 'playing'" class="live-badges">
        <span class="badge bg-danger"><i class="bi bi-broadcast me-1"></i>EN DIRECT</span>
        <span *ngIf="qualityLabel" class="badge bg-dark bg-opacity-75">{{ qualityLabel }}</span>
      </div>
    </div>
  `,
  styles: [`
    .live-box { position: relative; width: 100%; background: #000; border-radius: 12px; overflow: hidden; aspect-ratio: 16 / 9; max-height: 75vh; }
    .live-video { width: 100%; height: 100%; object-fit: contain; background: #000; display: block; }
    .live-overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #fff; background: rgba(0,0,0,.75); }
    .live-unmute { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); }
    .live-badges { position: absolute; top: 10px; left: 10px; display: flex; gap: 6px; }
  `]
})
export class LivePlayerComponent implements OnInit, OnDestroy, OnChanges {
  /** Point d'accès qui donne l'état du direct (/api/virtual-classes/{id}/live ou celui de l'invitation). */
  @Input({ required: true }) statusUrl!: string;
  @ViewChild('video', { static: true }) videoRef!: ElementRef<HTMLVideoElement>;
  /** Pendant que l'étudiant parle au professeur : le direct (décalé) est coupé pour éviter l'écho. */
  @Input() forceMute = false;

  state: 'waiting' | 'loading' | 'playing' | 'ended' | 'error' = 'waiting';
  errorMessage = '';
  muted = false;
  needsTap = false;
  qualityLabel = '';

  private currentUrl: string | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private session = 0;
  private mediaSource: MediaSource | null = null;
  private nativeTimer: ReturnType<typeof setInterval> | null = null;
  private objectUrl: string | null = null;
  private readonly silent = { context: new HttpContext().set(SILENT_ERRORS, true) };

  constructor(private http: HttpClient) {}

  ngOnInit() { this.pollStatus(); }

  /**
   * Fin d'une prise de parole : le direct a quelques secondes de retard et contient encore l'échange que
   * l'étudiant vient d'entendre en temps réel. Il reste muet jusqu'à ce que ce passage soit passé
   * (sinon l'étudiant réentend sa question et la réponse du professeur : « répétition de parole »).
   */
  private muteHoldUntil = 0;
  private muteHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private wasForced = false;

  ngOnChanges() {
    if (this.wasForced && !this.forceMute) {
      const holdMs = Math.min(15000, Math.max(4000, (this.liveLag() + LivePlayerComponent.PIPELINE_DELAY_S) * 1000));
      this.muteHoldUntil = Date.now() + holdMs;
      if (this.muteHoldTimer) clearTimeout(this.muteHoldTimer);
      this.muteHoldTimer = setTimeout(() => this.applyMute(), holdMs + 50);
    }
    if (this.forceMute) this.muteHoldUntil = 0;
    this.wasForced = this.forceMute;
    this.applyMute();
  }

  private applyMute() {
    const v = this.videoRef?.nativeElement;
    if (v) v.muted = this.muted || this.forceMute || Date.now() < this.muteHoldUntil;
  }

  /** Retard entre le professeur et l'image affichée, hors lecteur : envoi des morceaux (1 s) + découpe (1 s) + réseau. */
  private static readonly PIPELINE_DELAY_S = 3;
  /** Retard visé dans le lecteur, et seuils de rattrapage (accéléré léger, puis saut). */
  private static readonly TARGET_LAG_S = 1.5;
  private static readonly SPEEDUP_LAG_S = 2.5;
  private static readonly JUMP_LAG_S = 5;

  /** Secondes entre l'image affichée et la fin de ce qui est chargé (le plus récent du direct). */
  private liveLag(): number {
    const v = this.videoRef?.nativeElement;
    if (!v) return 0;
    const r = v.seekable?.length ? v.seekable : v.buffered;
    if (!r?.length) return 0;
    return Math.max(0, r.end(r.length - 1) - v.currentTime);
  }

  ngOnDestroy() {
    this.destroyed = true;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    if (this.muteHoldTimer) clearTimeout(this.muteHoldTimer);
    if (this.nativeTimer) clearInterval(this.nativeTimer);
    this.teardown();
  }

  restart() {
    this.currentUrl = null;
    this.teardown();
    this.state = 'waiting';
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.pollStatus();
  }

  unmute() {
    const v = this.videoRef.nativeElement;
    this.muted = false;
    this.muteHoldUntil = 0;
    v.muted = this.forceMute;
    v.play().then(() => this.needsTap = false).catch(() => this.needsTap = true);
  }

  /** Suit l'état du direct : démarrage, nouvelle diffusion (adresse changée), arrêt. */
  private async pollStatus() {
    if (this.destroyed) return;
    let delay = 5000;
    try {
      const st = await firstValueFrom(this.http.get<LiveStatus>(this.statusUrl, this.silent));
      if (st.live && st.url) {
        if (st.url !== this.currentUrl) {
          this.currentUrl = st.url;
          this.start(st.url);
        }
        delay = 10000;
      } else if (this.currentUrl) {
        // Diffusion arrêtée : on laisse finir ce qui est déjà chargé, puis on l'indique
        this.currentUrl = null;
        setTimeout(() => { if (!this.currentUrl) { this.teardown(); this.state = 'ended'; } }, 8000);
      }
    } catch { /* réseau coupé : on réessaie */ }
    this.statusTimer = setTimeout(() => this.pollStatus(), delay);
  }

  private async start(masterUrl: string) {
    this.teardown();
    const session = ++this.session;
    this.state = 'loading';
    const video = this.videoRef.nativeElement;
    try {
      if (supportsNativeHls()) {
        video.src = masterUrl;
        this.qualityLabel = 'Auto';
        await this.playWhenReady(video, session);
        // Safari / iPhone : le lecteur intégré démarre loin du direct ; on le rapproche régulièrement
        if (this.nativeTimer) clearInterval(this.nativeTimer);
        this.nativeTimer = setInterval(() => { if (session === this.session) this.keepNearLive(video); }, 1000);
        return;
      }
      await this.startMse(masterUrl, session);
    } catch (e: any) {
      if (session !== this.session) return;
      this.state = 'error';
      this.errorMessage = e?.message === 'unsupported'
        ? 'Ce navigateur ne peut pas lire le cours en direct. Utilisez Google Chrome, Microsoft Edge ou Safari à jour.'
        : 'Le cours en direct n\'a pas pu être chargé. Vérifiez votre connexion.';
    }
  }

  /** Lance la lecture ; si le navigateur refuse le son sans geste, lecture muette + bouton « activer le son ». */
  private async playWhenReady(video: HTMLVideoElement, session: number) {
    video.onplaying = () => { if (session === this.session) this.state = 'playing'; };
    try {
      await video.play();
    } catch {
      this.muted = true;
      video.muted = true;
      try { await video.play(); } catch { this.needsTap = true; }
    }
    if (session === this.session && !video.paused) this.state = 'playing';
  }

  // ── Lecteur MediaSource (Chrome, Edge, Firefox sur ordinateur) ──────────────────────────────

  private async startMse(masterUrl: string, session: number) {
    const MS: typeof MediaSource | undefined = (window as any).ManagedMediaSource || (window as any).MediaSource;
    if (!MS) throw new Error('unsupported');
    const variants = await this.loadMaster(masterUrl);
    if (!variants.length) throw new Error('playlist');
    const supported = variants.filter(v => MS.isTypeSupported(`video/mp4; codecs="${v.codecs}"`));
    if (!supported.length) throw new Error('unsupported');

    const video = this.videoRef.nativeElement;
    const ms = new MS();
    this.mediaSource = ms;
    (video as any).disableRemotePlayback = true;
    this.objectUrl = URL.createObjectURL(ms);
    video.src = this.objectUrl;
    await new Promise<void>(resolve => ms.addEventListener('sourceopen', () => resolve(), { once: true }));
    if (session !== this.session) return;

    // Connexion faible au départ : on commence en 360p, puis on monte si les segments arrivent vite
    let level = 0;
    const sb = ms.addSourceBuffer(`video/mp4; codecs="${supported[level].codecs}"`);
    let lastSeq = -1;
    let initUri: string | null = null;
    let started = false;
    let failures = 0;

    while (session === this.session && !this.destroyed) {
      const variant = supported[level];
      this.qualityLabel = variant.name === 'hd' ? '720p' : '360p';
      try {
        const pl = await this.loadMedia(variant.uri);
        if (lastSeq < 0 || pl.segments.every(s => s.seq > lastSeq + 1)) {
          // Début, ou trop de retard (segments déjà effacés) : on repart au dernier segment (1 s), au plus près du direct
          lastSeq = (pl.segments[Math.max(0, pl.segments.length - 2)]?.seq ?? 0) - 1;
        }
        let switchTo = level;
        for (const seg of pl.segments) {
          if (seg.seq <= lastSeq || session !== this.session) continue;
          if (initUri !== pl.init) {
            if (initUri && (sb as any).changeType) (sb as any).changeType(`video/mp4; codecs="${variant.codecs}"`);
            await this.append(sb, await this.fetchBytes(pl.init));
            initUri = pl.init;
          }
          const t0 = performance.now();
          const data = await this.fetchBytes(seg.uri);
          const bps = data.byteLength * 8 / Math.max(0.05, (performance.now() - t0) / 1000);
          await this.append(sb, data);
          lastSeq = seg.seq;
          if (!started && sb.buffered.length) {
            started = true;
            video.currentTime = sb.buffered.start(0);
            this.playWhenReady(video, session);
          }
          // Adaptation : descendre si le segment arrive juste à temps, monter si la marge est large
          if (level > 0 && bps < variant.bandwidth * 1.3) switchTo = level - 1;
          else if (level < supported.length - 1 && bps > supported[level + 1].bandwidth * 2) switchTo = level + 1;
          if (switchTo !== level) break;
        }
        level = switchTo;
        failures = 0;
        this.keepNearLive(video, sb);
        this.trimBuffer(video, sb);
      } catch {
        if (++failures >= 5 && session === this.session) {
          // Réseau très instable : on repart de zéro, au plus près du direct
          lastSeq = -1;
          failures = 0;
        }
      }
      // Segments d'1 s : liste relue deux fois par seconde
      await new Promise(r => setTimeout(r, 500));
    }
  }

  /**
   * Reste proche du direct : léger accéléré (imperceptible) quand le retard grandit, saut au plus récent
   * s'il devient trop grand (connexion qui a calé).
   */
  private keepNearLive(video: HTMLVideoElement, sb?: SourceBuffer) {
    if (sb?.updating) return;
    const lag = this.liveLag();
    if (lag > LivePlayerComponent.JUMP_LAG_S) {
      video.currentTime = video.currentTime + lag - LivePlayerComponent.TARGET_LAG_S;
      video.playbackRate = 1;
    } else if (lag > LivePlayerComponent.SPEEDUP_LAG_S) {
      video.playbackRate = 1.1;
    } else if (lag < LivePlayerComponent.TARGET_LAG_S) {
      video.playbackRate = 1;
    }
    if (video.paused && !this.needsTap && this.state === 'playing') video.play().catch(() => {});
  }

  /** Garde peu de vidéo en mémoire. */
  private trimBuffer(video: HTMLVideoElement, sb: SourceBuffer) {
    if (!sb.buffered.length || sb.updating) return;
    const start = sb.buffered.start(0);
    if (video.currentTime - start > 90) {
      try { sb.remove(start, video.currentTime - 60); } catch { /* occupé : au prochain tour */ }
    }
  }

  private append(sb: SourceBuffer, data: ArrayBuffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', fail); resolve(); };
      const fail = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', fail); reject(new Error('append')); };
      const go = () => {
        sb.addEventListener('updateend', done);
        sb.addEventListener('error', fail);
        try { sb.appendBuffer(data); } catch (e) { fail(); }
      };
      if (sb.updating) sb.addEventListener('updateend', go, { once: true }); else go();
    });
  }

  private async loadMaster(url: string): Promise<Variant[]> {
    const text = await this.fetchText(url);
    const lines = text.split(/\r?\n/);
    const variants: Variant[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = lines[i].substring(18);
      const bandwidth = Number(/(?:^|,)BANDWIDTH=(\d+)/.exec(attrs)?.[1] || 0);
      const codecs = /CODECS="([^"]+)"/.exec(attrs)?.[1] || 'avc1.64001f,mp4a.40.2';
      let j = i + 1;
      while (j < lines.length && (!lines[j].trim() || lines[j].startsWith('#'))) j++;
      if (j < lines.length) {
        const uri = new URL(lines[j].trim(), new URL(url, location.href)).toString();
        variants.push({ bandwidth, codecs, uri, name: lines[j].split('/')[0] });
      }
    }
    return variants.sort((a, b) => a.bandwidth - b.bandwidth);
  }

  private async loadMedia(url: string): Promise<{ init: string; segments: Segment[] }> {
    const text = await this.fetchText(url);
    const base = new URL(url, location.href);
    let seq = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] || 0);
    const init = new URL(/#EXT-X-MAP:URI="([^"]+)"/.exec(text)?.[1] || 'init.mp4', base).toString();
    const segments: Segment[] = [];
    for (const line of text.split(/\r?\n/)) {
      const l = line.trim();
      if (!l || l.startsWith('#')) continue;
      segments.push({ seq: seq++, uri: new URL(l, base).toString() });
    }
    return { init, segments };
  }

  private async fetchText(url: string): Promise<string> {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    return r.text();
  }

  private async fetchBytes(url: string): Promise<ArrayBuffer> {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    return r.arrayBuffer();
  }

  private teardown() {
    this.session++;
    if (this.nativeTimer) { clearInterval(this.nativeTimer); this.nativeTimer = null; }
    const video = this.videoRef?.nativeElement;
    if (video) {
      video.onplaying = null;
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    if (this.objectUrl) { URL.revokeObjectURL(this.objectUrl); this.objectUrl = null; }
    this.mediaSource = null;
    this.qualityLabel = '';
  }
}
