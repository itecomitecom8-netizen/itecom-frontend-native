import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { SILENT_ERRORS } from '../../core/interceptors/error.interceptor';
import { DialogService } from '../../core/services/dialog.service';
import { checkMicrophone } from './microphone-check';
import { VoiceLink } from './voice-link';

interface Hand { key: string; name: string; raisedAt: number; }
interface Floor { hands: Hand[]; speaker: Hand | null; me: string; canManage: boolean; allMuted?: boolean; meMuted?: boolean; }

/**
 * Étudiant ou invité : lever la main, puis parler au professeur quand il donne la parole.
 * La voix passe en direct par le serveur ITECOM ; le professeur l'ajoute au cours diffusé (toute la classe l'entend).
 */
@Component({
  selector: 'app-student-floor',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="floor d-flex flex-wrap align-items-center gap-2">
      <ng-container [ngSwitch]="state">
        <ng-container *ngSwitchCase="'idle'">
          <button class="btn btn-outline-primary btn-sm" [disabled]="busy" (click)="raise()">
            <i class="bi bi-hand-index-thumb me-1"></i>Lever la main pour parler
          </button>
          <span class="small text-muted">ou écrivez votre question dans le chat</span>
        </ng-container>

        <ng-container *ngSwitchCase="'raised'">
          <span class="badge bg-warning text-dark py-2 px-3"><i class="bi bi-hand-index-thumb-fill me-1"></i>Main levée
            <span *ngIf="position > 0"> · {{ position }}<sup>e</sup> dans la file</span></span>
          <button class="btn btn-outline-secondary btn-sm" [disabled]="busy" (click)="lower()">Baisser la main</button>
          <span class="small text-muted">Le professeur va vous donner la parole.</span>
        </ng-container>

        <ng-container *ngSwitchCase="'granted'">
          <div class="alert alert-success py-2 px-3 mb-0 d-flex flex-wrap align-items-center gap-2 w-100">
            <i class="bi bi-mic-fill fs-5"></i>
            <strong class="me-auto">Le professeur vous donne la parole</strong>
            <button class="btn btn-success btn-sm fw-semibold" [disabled]="busy" (click)="speak()">
              <span *ngIf="busy" class="spinner-border spinner-border-sm me-1"></span>
              <i *ngIf="!busy" class="bi bi-mic me-1"></i>Parler maintenant
            </button>
            <button class="btn btn-outline-secondary btn-sm" (click)="endTurn()">Je n'ai plus de question</button>
          </div>
        </ng-container>

        <ng-container *ngSwitchCase="'speaking'">
          <div class="alert alert-danger py-2 px-3 mb-0 d-flex flex-wrap align-items-center gap-2 w-100">
            <span class="rec-dot"></span>
            <strong>Vous avez la parole</strong>
            <span *ngIf="micOn" class="small">: le professeur et la classe vous entendent.</span>
            <span *ngIf="micOn" class="level ms-2" [title]="'Niveau du micro'"><span [style.width.%]="micLevel * 100"></span></span>
            <span *ngIf="mutedByHost" class="badge bg-dark"><i class="bi bi-mic-mute-fill me-1"></i>Micro coupé par le professeur</span>
            <span *ngIf="!mutedByHost && !selfMicOn" class="badge bg-secondary"><i class="bi bi-mic-mute-fill me-1"></i>Micro coupé</span>
            <button class="btn btn-sm ms-auto" [class.btn-outline-dark]="selfMicOn" [class.btn-success]="!selfMicOn"
                    [disabled]="mutedByHost" (click)="toggleMic()"
                    [title]="mutedByHost ? 'Le professeur a coupé votre micro : il doit le réactiver' : ''">
              <i class="bi me-1" [class.bi-mic-mute]="selfMicOn" [class.bi-mic]="!selfMicOn"></i>
              {{ selfMicOn ? 'Couper mon micro' : 'Activer mon micro' }}</button>
            <button class="btn btn-danger btn-sm" (click)="endTurn()"><i class="bi bi-x-circle me-1"></i>Terminer</button>
            <span class="small w-100"><i class="bi bi-headphones me-1"></i>Avec des écouteurs, le son est plus net et sans écho.</span>
          </div>
        </ng-container>
      </ng-container>
      <div *ngIf="error" class="text-danger small w-100">{{ error }}</div>
    </div>
  `,
  styles: [`
    .floor { margin-top: 10px; }
    .rec-dot { width: 10px; height: 10px; border-radius: 50%; background: #dc2626; animation: blink 1s infinite; }
    @keyframes blink { 50% { opacity: .3; } }
    .level { display: inline-block; width: 80px; height: 8px; background: rgba(0,0,0,.15); border-radius: 4px; overflow: hidden; }
    .level span { display: block; height: 100%; background: #16a34a; transition: width .1s; }
  `]
})
export class StudentFloorComponent implements OnInit, OnDestroy {
  /** /api/virtual-classes/{id} ou /api/public/virtual-classes/invite/{token} */
  @Input({ required: true }) apiBase!: string;
  /** Invité : identifiant de son navigateur. */
  @Input() session: string | null = null;
  /** Adresse du canal audio (voiceSocketUrl). */
  @Input({ required: true }) voiceUrl!: () => string;
  /** true pendant que l'étudiant parle : le direct (décalé) est coupé pour éviter l'écho. */
  @Output() speakingChange = new EventEmitter<boolean>();

  state: 'idle' | 'raised' | 'granted' | 'speaking' = 'idle';
  position = 0;
  busy = false;
  error = '';
  micLevel = 0;
  /** Choix de l'étudiant (bouton « Couper / Activer mon micro »). */
  selfMicOn = true;
  /** Micro coupé par le professeur ou un administrateur : l'étudiant ne peut pas le rallumer lui-même. */
  mutedByHost = false;
  /** Le micro envoie vraiment le son. */
  get micOn(): boolean { return this.selfMicOn && !this.mutedByHost; }

  private timer: ReturnType<typeof setInterval> | null = null;
  private link: VoiceLink | null = null;
  private mic: MediaStream | null = null;
  private meterCtx: AudioContext | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private readonly silent = { context: new HttpContext().set(SILENT_ERRORS, true) };

  constructor(private http: HttpClient, private dialogs: DialogService) {}

  ngOnInit() {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 2500);
  }

  ngOnDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.stopVoice();
  }

  private get params(): HttpParams {
    return this.session ? new HttpParams().set('session', this.session) : new HttpParams();
  }

  private refresh() {
    this.http.get<Floor>(`${this.apiBase}/floor`, { ...this.silent, params: this.params }).subscribe({
      next: f => {
        const wasMutedByHost = this.mutedByHost;
        this.mutedByHost = !!f.meMuted;
        if (this.mutedByHost !== wasMutedByHost) {
          this.applyMic();
          if (this.state === 'speaking') this.dialogs.toast(this.mutedByHost
            ? 'Le professeur a coupé votre micro.' : 'Le professeur a réactivé votre micro.', this.mutedByHost ? 'warning' : 'success');
        }
        const mine = f.speaker?.key === f.me;
        if (mine) {
          if (this.state !== 'speaking') this.state = 'granted';
        } else {
          if (this.state === 'speaking' || this.state === 'granted') {
            this.stopVoice();
            this.dialogs.toast('Votre prise de parole est terminée.', 'info');
          }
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

  /** Clic « Parler maintenant » : micro, puis canal audio avec le professeur. */
  async speak() {
    this.busy = true;
    this.error = '';
    try {
      if (!(await checkMicrophone(this.dialogs))) { this.busy = false; return; }
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      this.link = new VoiceLink(this.voiceUrl());
      await this.link.open();
      this.link.sendFrom(this.mic);
      this.selfMicOn = true;
      this.applyMic();
      this.startMeter(this.mic);
      this.state = 'speaking';
      this.speakingChange.emit(true);
    } catch {
      this.stopVoice();
      this.error = 'Le micro ou la connexion audio n\'a pas pu démarrer. Vérifiez l\'autorisation du micro, ou écrivez votre question dans le chat.';
    }
    this.busy = false;
  }

  /** L'étudiant coupe ou rallume son micro (sans quitter la prise de parole). */
  toggleMic() {
    if (this.mutedByHost) return;
    this.selfMicOn = !this.selfMicOn;
    this.applyMic();
  }

  /** Micro coupé = piste désactivée : plus aucun son n'est capté ni envoyé. */
  private applyMic() {
    this.mic?.getAudioTracks().forEach(t => t.enabled = this.micOn);
    if (!this.micOn) this.micLevel = 0;
  }

  endTurn() {
    this.stopVoice();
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
        an.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
        this.micLevel = Math.min(1, peak * 1.5);
      }, 100);
    } catch { /* indicateur facultatif */ }
  }

  private stopVoice() {
    const wasSpeaking = this.state === 'speaking';
    this.link?.close();
    this.link = null;
    this.mic?.getTracks().forEach(t => t.stop());
    this.mic = null;
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = null;
    this.meterCtx?.close().catch(() => {});
    this.meterCtx = null;
    this.micLevel = 0;
    if (wasSpeaking) this.speakingChange.emit(false);
  }
}
