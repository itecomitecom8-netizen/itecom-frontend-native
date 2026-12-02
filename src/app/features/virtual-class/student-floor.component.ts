import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { SILENT_ERRORS } from '../../core/interceptors/error.interceptor';
import { DialogService } from '../../core/services/dialog.service';
import { VoiceLink } from './voice-link';

interface Hand { key: string; name: string; raisedAt: number; }
interface Floor { hands: Hand[]; speaker: Hand | null; me: string; canManage: boolean; allMuted?: boolean; meMuted?: boolean; }

/**
 * Étudiant ou invité dans la salle : conférence audio (micro ouvert par défaut, tout le monde s'entend en
 * temps réel par le serveur ITECOM), bouton pour couper / rallumer son micro, et main levée.
 */
@Component({
  selector: 'app-student-floor',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="floor d-flex flex-wrap align-items-center gap-2">
      <!-- Micro et son -->
      <button *ngIf="voiceState === 'on'" class="btn btn-sm" [class.btn-outline-dark]="micOn" [class.btn-success]="!micOn"
              [disabled]="mutedByHost || !hasMic" (click)="toggleMic()"
              [title]="mutedByHost ? 'Le professeur a coupé votre micro : il doit le réactiver' : ''">
        <i class="bi me-1" [class.bi-mic-fill]="micOn" [class.bi-mic-mute-fill]="!micOn"></i>
        {{ micOn ? 'Couper mon micro' : 'Activer mon micro' }}</button>
      <span *ngIf="voiceState === 'on' && micOn" class="level" title="Niveau de votre micro"><span [style.width.%]="micLevel * 100"></span></span>
      <span *ngIf="mutedByHost" class="badge bg-dark"><i class="bi bi-mic-mute-fill me-1"></i>Micro coupé par le professeur</span>
      <span *ngIf="voiceState === 'on' && !hasMic" class="badge bg-secondary"><i class="bi bi-mic-mute me-1"></i>Pas de micro autorisé : vous écoutez seulement</span>
      <button *ngIf="link?.playbackBlocked" class="btn btn-warning btn-sm fw-semibold" (click)="unlockSound()">
        <i class="bi bi-volume-up-fill me-1"></i>Activer le son</button>
      <span *ngIf="voiceState === 'connecting'" class="small text-muted"><span class="spinner-border spinner-border-sm me-1"></span>Connexion audio…</span>
      <button *ngIf="voiceState === 'off'" class="btn btn-outline-primary btn-sm" (click)="connectVoice()">
        <i class="bi bi-mic me-1"></i>Rejoindre l'audio</button>

      <!-- Main levée -->
      <ng-container [ngSwitch]="state">
        <button *ngSwitchCase="'idle'" class="btn btn-outline-primary btn-sm" [disabled]="busy" (click)="raise()">
          <i class="bi bi-hand-index-thumb me-1"></i>Lever la main</button>
        <ng-container *ngSwitchCase="'raised'">
          <span class="badge bg-warning text-dark py-2 px-3"><i class="bi bi-hand-index-thumb-fill me-1"></i>Main levée
            <span *ngIf="position > 0"> · {{ position }}<sup>e</sup></span></span>
          <button class="btn btn-outline-secondary btn-sm" [disabled]="busy" (click)="lower()">Baisser la main</button>
        </ng-container>
        <ng-container *ngSwitchCase="'granted'">
          <span class="badge bg-success py-2 px-3"><i class="bi bi-mic-fill me-1"></i>Le professeur vous donne la parole</span>
          <button class="btn btn-outline-secondary btn-sm" (click)="endTurn()">J'ai terminé</button>
        </ng-container>
      </ng-container>
      <span class="small text-muted w-100"><i class="bi bi-headphones me-1"></i>Avec des écouteurs, le son est plus net et sans écho.</span>
      <div *ngIf="error" class="text-danger small w-100">{{ error }}</div>
    </div>
  `,
  styles: [`
    .floor { margin-top: 10px; }
    .level { display: inline-block; width: 80px; height: 8px; background: rgba(0,0,0,.15); border-radius: 4px; overflow: hidden; }
    .level span { display: block; height: 100%; background: #16a34a; transition: width .1s; }
  `]
})
export class StudentFloorComponent implements OnInit, OnDestroy {
  /** /api/virtual-classes/{id} ou /api/public/virtual-classes/invite/{token} */
  @Input({ required: true }) apiBase!: string;
  /** Invité : identifiant de son navigateur. */
  @Input() session: string | null = null;
  /** Adresse de la conférence audio (voiceSocketUrl). */
  @Input({ required: true }) voiceUrl!: () => string;
  /**
   * true tant que la personne est dans la conférence audio : elle entend le professeur en temps réel,
   * le son du direct (décalé de quelques secondes) est donc coupé (sinon tout serait entendu deux fois).
   */
  @Output() speakingChange = new EventEmitter<boolean>();

  state: 'idle' | 'raised' | 'granted' = 'idle';
  voiceState: 'off' | 'connecting' | 'on' = 'off';
  position = 0;
  busy = false;
  error = '';
  micLevel = 0;
  hasMic = false;
  /** Choix de la personne (bouton « Couper / Activer mon micro ») : ouvert par défaut. */
  selfMicOn = true;
  /** Micro coupé par le professeur ou un administrateur : la personne ne peut pas le rallumer elle-même. */
  mutedByHost = false;
  /** Le micro envoie vraiment le son. */
  get micOn(): boolean { return this.hasMic && this.selfMicOn && !this.mutedByHost; }

  link: VoiceLink | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private mic: MediaStream | null = null;
  private meterCtx: AudioContext | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private wantVoice = true;
  private readonly silent = { context: new HttpContext().set(SILENT_ERRORS, true) };

  constructor(private http: HttpClient, private dialogs: DialogService) {}

  ngOnInit() {
    this.refresh();
    this.connectVoice();
    this.timer = setInterval(() => {
      this.refresh();
      // Connexion audio perdue (réseau, mise à jour du serveur) : on se reconnecte tout seul
      if (this.wantVoice && this.voiceState === 'on' && !this.link?.connected) this.reconnect();
    }, 2500);
  }

  ngOnDestroy() {
    this.destroyed = true;
    if (this.timer) clearInterval(this.timer);
    this.stopVoice();
  }

  private get params(): HttpParams {
    return this.session ? new HttpParams().set('session', this.session) : new HttpParams();
  }

  /** Entrée dans la conférence : micro ouvert par défaut (s'il est autorisé), écoute de tous les autres. */
  async connectVoice() {
    if (this.voiceState === 'connecting' || this.destroyed) return;
    this.wantVoice = true;
    this.voiceState = 'connecting';
    this.error = '';
    try {
      if (!this.mic) {
        try {
          this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        } catch {
          this.mic = null;   // micro refusé ou absent : la personne écoute seulement
        }
      }
      this.hasMic = !!this.mic;
      const link = new VoiceLink(this.voiceUrl());
      await link.open();
      if (this.destroyed) { link.close(); return; }
      this.link = link;
      if (this.mic) {
        link.sendFrom(this.mic);
        this.applyMic();
        if (!this.meterTimer) this.startMeter(this.mic);
      }
      this.voiceState = 'on';
      this.speakingChange.emit(true);
    } catch {
      this.voiceState = 'off';
      this.speakingChange.emit(false);
      this.error = 'La connexion audio n\'a pas pu s\'ouvrir. Réessayez avec « Rejoindre l\'audio », ou écrivez dans le chat.';
    }
  }

  private reconnect() {
    this.link?.close();
    this.link = null;
    this.voiceState = 'off';
    this.connectVoice();
  }

  unlockSound() {
    this.link?.resumePlayback();
  }

  private refresh() {
    this.http.get<Floor>(`${this.apiBase}/floor`, { ...this.silent, params: this.params }).subscribe({
      next: f => {
        const wasMutedByHost = this.mutedByHost;
        this.mutedByHost = !!f.meMuted;
        if (this.mutedByHost !== wasMutedByHost) {
          this.applyMic();
          this.dialogs.toast(this.mutedByHost
            ? 'Le professeur a coupé votre micro.' : 'Le professeur a réactivé votre micro.', this.mutedByHost ? 'warning' : 'success');
        }
        if (f.speaker?.key === f.me) {
          this.state = 'granted';
        } else {
          const idx = f.hands.findIndex(h => h.key === f.me);
          this.state = idx >= 0 ? 'raised' : 'idle';
          this.position = idx + 1;
        }
      },
      error: () => {}
    });
  }

  raise() {
    this.busy = true;
    this.error = '';
    this.http.post(`${this.apiBase}/hand`, {}, { ...this.silent, params: this.params }).subscribe({
      next: () => { this.busy = false; this.state = 'raised'; this.refresh(); },
      error: e => { this.busy = false; this.error = e?.error?.message || 'Impossible de lever la main. Réessayez.'; }
    });
  }

  lower() {
    this.busy = true;
    this.http.delete(`${this.apiBase}/hand`, { ...this.silent, params: this.params }).subscribe({
      next: () => { this.busy = false; this.state = 'idle'; },
      error: () => { this.busy = false; }
    });
  }

  /** Couper / rallumer son micro (le son des autres continue d'arriver). */
  toggleMic() {
    if (this.mutedByHost) return;
    this.selfMicOn = !this.selfMicOn;
    this.applyMic();
    this.link?.resumePlayback();
  }

  /** Micro coupé = piste désactivée : plus aucun son n'est capté ni envoyé. */
  private applyMic() {
    this.mic?.getAudioTracks().forEach(t => t.enabled = this.micOn);
    if (!this.micOn) this.micLevel = 0;
  }

  endTurn() {
    this.state = 'idle';
    this.http.delete(`${this.apiBase}/floor`, { ...this.silent, params: this.params }).subscribe({ error: () => {} });
  }

  private startMeter(stream: MediaStream) {
    try {
      this.meterCtx = new AudioContext();
      const an = this.meterCtx.createAnalyser();
      an.fftSize = 512;
      this.meterCtx.createMediaStreamSource(stream).connect(an);
      const data = new Uint8Array(an.fftSize);
      this.meterTimer = setInterval(() => {
        if (!this.micOn) { this.micLevel = 0; return; }
        an.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
        this.micLevel = Math.min(1, peak * 1.5);
      }, 100);
    } catch { /* indicateur facultatif */ }
  }

  private stopVoice() {
    this.wantVoice = false;
    this.link?.close();
    this.link = null;
    this.mic?.getTracks().forEach(t => t.stop());
    this.mic = null;
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = null;
    this.meterCtx?.close().catch(() => {});
    this.meterCtx = null;
    this.micLevel = 0;
    if (this.voiceState !== 'off') this.speakingChange.emit(false);
    this.voiceState = 'off';
  }
}
