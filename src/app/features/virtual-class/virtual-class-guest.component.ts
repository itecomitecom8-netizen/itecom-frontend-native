import { Component, HostListener, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { SILENT_ERRORS } from '../../core/interceptors/error.interceptor';
import { DialogService } from '../../core/services/dialog.service';
import { ScreenWakeLock } from './microphone-check';
import { LivePlayerComponent } from './live-player.component';
import { ClassSidePanelComponent } from './class-side-panel.component';
import { StudentFloorComponent } from './student-floor.component';
import { voiceSocketUrl } from './voice-link';
import { AuthService } from '../../core/services/auth.service';


interface InviteInfo {
  title: string; description: string | null; scheduledAt: string | null; durationMinutes: number | null;
  teacherName: string | null; status: string; shared: boolean; guestName: string | null;
  canJoin: boolean; message: string | null;
  /** Le visiteur connecté anime la séance (professeur ou admin) : il entre dans la salle complète. */
  hostClassId: number | null;
  /** Numéro de la séance (canal audio de la prise de parole). */
  classId: number;
}

interface JoinResponse { displayName: string; attendanceId: number; }

const SESSION_KEY = 'itecom-guest-session';
const NAME_KEY = 'itecom-guest-name';

/**
 * Classe virtuelle ouverte par un lien d'invitation, sans compte ni connexion :
 * lien partagé de la séance (l'invité saisit son nom) ou invitation personnelle reçue par email.
 */
@Component({
  selector: 'app-virtual-class-guest',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, LivePlayerComponent, ClassSidePanelComponent, StudentFloorComponent],
  template: `
    <div class="guest-page">
      <header class="guest-header">
        <span class="fw-bold"><i class="bi bi-mortarboard-fill me-2"></i>ITECOM</span>
        <span class="small opacity-75">Classe virtuelle</span>
      </header>

      <div *ngIf="loading" class="text-center py-5"><div class="spinner-border text-primary"></div></div>

      <div *ngIf="!loading && notFound" class="guest-card text-center">
        <div class="display-6 mb-2"><i class="bi bi-link-45deg"></i></div>
        <h1 class="h4 fw-bold">Lien introuvable</h1>
        <p class="text-muted mb-0">Ce lien d'invitation n'existe pas ou a été supprimé. Demandez un nouveau lien au professeur.</p>
      </div>

      <ng-container *ngIf="!loading && info">
        <!-- Avant l'entrée -->
        <div *ngIf="!inRoom && !left" class="guest-card">
          <h1 class="h4 fw-bold mb-1">{{ info.title }}</h1>
          <p *ngIf="info.description" class="text-muted mb-3">{{ info.description }}</p>
          <ul class="list-unstyled small text-muted d-flex flex-column gap-1 mb-4">
            <li *ngIf="info.scheduledAt"><i class="bi bi-calendar3 me-2 text-primary"></i>{{ info.scheduledAt | date:'EEEE d MMMM y, HH:mm':'':'fr' }}
              <span *ngIf="info.durationMinutes"> · {{ info.durationMinutes }} min</span></li>
            <li *ngIf="info.teacherName"><i class="bi bi-person me-2 text-primary"></i>{{ info.teacherName }}</li>
          </ul>

          <div *ngIf="error && !info.canJoin" class="alert alert-danger py-2 small">{{ error }}</div>
          <div *ngIf="!info.canJoin" class="alert mb-0 d-flex gap-2" [ngClass]="waiting ? 'alert-info' : 'alert-secondary'" role="status">
            <i class="bi" [ngClass]="waiting ? 'bi-hourglass-split' : 'bi-info-circle'"></i>
            <div>
              <div>{{ info.message }}</div>
              <div *ngIf="waiting" class="small mt-1 opacity-75">Vérification automatique toutes les 15 secondes.</div>
            </div>
          </div>

          <form *ngIf="info.canJoin" (ngSubmit)="join()" class="d-flex flex-column gap-3">
            <div *ngIf="info.shared">
              <label for="guest-name" class="form-label fw-semibold">Votre prénom et nom</label>
              <input id="guest-name" name="name" class="form-control form-control-lg" [(ngModel)]="name"
                     autocomplete="name" maxlength="80" required placeholder="Ex : Awa Diop">
              <div class="form-text">Ce nom est affiché au professeur et aux autres participants.</div>
            </div>
            <p *ngIf="!info.shared" class="mb-0">Bonjour <strong>{{ info.guestName }}</strong>, vous pouvez entrer dans la séance.</p>
            <div *ngIf="error" class="alert alert-danger py-2 mb-0 small">{{ error }}</div>
            <button type="submit" class="btn btn-primary btn-lg fw-semibold" [disabled]="joining || (info.shared && name.trim().length < 2)">
              <span *ngIf="joining" class="spinner-border spinner-border-sm me-2"></span>
              <i *ngIf="!joining" class="bi bi-camera-video-fill me-2"></i>Rejoindre la classe
            </button>
            <p class="small text-muted mb-0">Aucun compte n'est nécessaire. Gardez cette page ouverte pendant tout le cours.</p>
          </form>

          <p *ngIf="!auth.isAuthenticated" class="small text-muted mt-4 mb-0 pt-3 border-top">
            <i class="bi bi-person-video3 me-1"></i>Vous êtes le professeur de cette séance ?
            <a routerLink="/auth/login" [queryParams]="{ returnUrl: '/classe/' + token }">Connectez-vous</a>
            pour l'animer avec ce même lien.
          </p>
        </div>

        <!-- Dans la salle -->
        <div *ngIf="inRoom" class="guest-room">
          <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
            <h1 class="h6 fw-bold mb-0 flex-grow-1">{{ info.title }}</h1>
            <span class="small text-muted"><i class="bi bi-person-circle me-1"></i>{{ displayName }}</span>
            <button class="btn btn-sm btn-outline-secondary" (click)="leave()"><i class="bi bi-box-arrow-right me-1"></i>Quitter</button>
          </div>
          <div *ngIf="offline" class="alert alert-danger small py-2 d-flex gap-2" role="alert">
            <i class="bi bi-wifi-off"></i>
            <span>Connexion internet perdue. Restez sur cette page : le cours reprend automatiquement dès le retour du réseau.</span>
          </div>
          <div class="row g-3">
            <div class="col-lg-8 col-xl-9">
              <app-live-player [statusUrl]="base + '/live'" [forceMute]="speaking"></app-live-player>
              <app-student-floor [apiBase]="base" [session]="sessionId" [voiceUrl]="voiceUrl"
                                 (speakingChange)="speaking = $event"></app-student-floor>
            </div>
            <div class="col-lg-4 col-xl-3">
              <app-class-side-panel [apiBase]="base" [session]="sessionId" [myName]="displayName"></app-class-side-panel>
            </div>
          </div>
        </div>

        <div *ngIf="left" class="guest-card text-center">
          <div class="display-6 mb-2"><i class="bi bi-check-circle text-success"></i></div>
          <h2 class="h5 fw-bold">Vous avez quitté la séance</h2>
          <button class="btn btn-outline-primary mt-2" (click)="rejoin()">Revenir dans la séance</button>
        </div>
      </ng-container>
    </div>
  `,
  styles: [`
    .guest-page { min-height: 100vh; background: #f4f6fb; padding-bottom: 24px; }
    .guest-header { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px;
      background: linear-gradient(135deg, #0b2a6f, #1d6ff2); color: #fff; }
    .guest-card { max-width: 560px; margin: 32px auto 0; background: #fff; border-radius: 16px; padding: 28px;
      box-shadow: 0 4px 18px rgba(15, 23, 42, .08); }
    .guest-room { padding: 16px; }
    @media (max-width: 576px) { .guest-card { margin: 16px; padding: 20px; } .guest-room { padding: 8px; } }
  `]
})
export class VirtualClassGuestComponent implements OnInit, OnDestroy {

  token = '';
  info: InviteInfo | null = null;
  loading = true;
  notFound = false;
  name = '';
  joining = false;
  error = '';
  inRoom = false;
  offline = !navigator.onLine;
  private readonly wakeLock = new ScreenWakeLock();
  left = false;
  displayName = '';

  private session = '';
  private attendanceId: number | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private waitPoll: ReturnType<typeof setInterval> | null = null;
  private rollCallPoll: ReturnType<typeof setInterval> | null = null;
  private answeringCallId: number | null = null;
  private readonly silent = { context: new HttpContext().set(SILENT_ERRORS, true) };

  constructor(private route: ActivatedRoute, private router: Router, private http: HttpClient,
              private dialogs: DialogService, public auth: AuthService) {}

  get waiting(): boolean {
    return !!this.info && !this.info.canJoin && this.info.status === 'SCHEDULED';
  }

  ngOnInit() {
    this.token = this.route.snapshot.paramMap.get('token') || '';
    this.session = this.loadSession();
    this.name = this.readStorage(NAME_KEY) || '';
    this.loadInfo();
  }

  @HostListener('window:beforeunload')
  beforeUnload() { this.sendLeave(true); }

  @HostListener('window:offline')
  onOffline() { this.offline = true; }

  @HostListener('window:online')
  onOnline() { this.offline = false; }

  ngOnDestroy() {
    this.teardown();
  }

  get sessionId(): string { return this.session; }

  /** L'invité parle au professeur : son direct (décalé) est coupé pour éviter l'écho. */
  speaking = false;
  readonly voiceUrl = () => voiceSocketUrl(this.info?.classId ?? 0, { invite: this.token, session: this.session });

  get base(): string { return `/api/public/virtual-classes/invite/${encodeURIComponent(this.token)}`; }
  private get sessionParams(): HttpParams { return new HttpParams().set('session', this.session); }

  private loadInfo() {
    this.http.get<InviteInfo>(this.base, this.silent).subscribe({
      next: info => {
        // Professeur connecté : même lien, mais il entre en animateur (démarrage, enregistrement, appel)
        if (info.hostClassId) {
          this.router.navigate(['/virtual-class', info.hostClassId, 'room'], { replaceUrl: true });
          return;
        }
        this.info = info;
        this.loading = false;
        // Séance pas encore démarrée : la page s'actualise seule
        if (this.waiting && !this.waitPoll) this.waitPoll = setInterval(() => this.refreshInfo(), 15_000);
      },
      error: () => { this.loading = false; this.notFound = true; }
    });
  }

  private refreshInfo() {
    this.http.get<InviteInfo>(this.base, this.silent).subscribe({
      next: info => {
        this.info = info;
        if (!this.waiting && this.waitPoll) { clearInterval(this.waitPoll); this.waitPoll = null; }
      },
      error: () => {}
    });
  }

  async join() {
    if (!this.info || this.joining) return;
    this.joining = true;
    this.error = '';
    if (this.info.shared) this.writeStorage(NAME_KEY, this.name.trim());
    try {
      const res = await firstValueFrom(this.http.post<JoinResponse>(`${this.base}/join`,
        { name: this.info.shared ? this.name : null, session: this.session }, this.silent));
      this.attendanceId = res.attendanceId;
      this.displayName = res.displayName;
      this.inRoom = true;
      this.left = false;
      this.joining = false;
      this.wakeLock.start();
      this.heartbeat = setInterval(() => {
        if (!this.attendanceId) return;
        this.http.post(`${this.base}/attendance/${this.attendanceId}/heartbeat`, {},
          { ...this.silent, params: this.sessionParams }).subscribe({
          // Entrée depuis un autre appareil ou onglet : une seule connexion par personne, celle-ci quitte la salle
          error: e => { if (e?.status === 409) this.replaced(e.error?.message); }
        });
      }, 30_000);
      this.checkRollCall();
      this.rollCallPoll = setInterval(() => this.checkRollCall(), 15_000);
    } catch (e: any) {
      this.joining = false;
      this.error = e?.error?.message || (e?.status === 0 || !navigator.onLine
        ? 'Pas de connexion internet. Vérifiez votre réseau (données mobiles ou Wi-Fi) puis réessayez.'
        : 'Impossible de rejoindre la séance. Vérifiez votre connexion puis réessayez.');
      if (e?.status === 409) this.refreshInfo();
    }
  }

  rejoin() { this.join(); }

  private replaced(message?: string) {
    this.attendanceId = null;
    this.leave();
    this.dialogs.alert({
      title: 'Connexion sur un autre appareil', icon: 'bi-phone', tone: 'warning', confirmText: "J'ai compris",
      message: message || 'Vous êtes entré(e) dans la séance depuis un autre appareil : une seule connexion par personne.'
    });
  }

  leave() {
    this.teardown();
    this.inRoom = false;
    this.left = true;
  }

  /** Ferme la visio et la présence (sans changer d'écran). */
  private teardown() {
    this.sendLeave();
    this.stopTimers();
    this.wakeLock.stop();
  }

  /** Appel du professeur : « Je suis présent ». */
  private checkRollCall() {
    if (this.answeringCallId) return;
    this.http.get<{ id: number; secondsLeft: number } | null>(`${this.base}/roll-calls/active`,
      { ...this.silent, params: this.sessionParams }).subscribe({
      next: call => {
        if (!call || this.answeringCallId) return;
        this.answeringCallId = call.id;
        this.dialogs.alert({
          title: 'Appel du professeur', icon: 'bi-person-raised-hand', tone: 'warning', confirmText: 'Je suis présent',
          message: `Confirmez votre présence dans les ${Math.ceil(call.secondsLeft / 60)} minute(s).`
        }).then(() => {
          this.http.post(`${this.base}/roll-calls/${call.id}/answer`, {}, { ...this.silent, params: this.sessionParams }).subscribe({
            next: () => { this.answeringCallId = null; this.dialogs.toast('Présence confirmée.'); },
            error: err => { this.answeringCallId = null; this.dialogs.toast(err.error?.message || 'Présence non enregistrée.', 'danger'); }
          });
        });
      },
      error: () => {}
    });
  }

  /** @param unloading page en cours de fermeture : envoi en keepalive pour que la requête aboutisse. */
  private sendLeave(unloading = false) {
    if (!this.attendanceId) return;
    const url = `${this.base}/attendance/${this.attendanceId}/leave?session=${encodeURIComponent(this.session)}`;
    this.attendanceId = null;
    if (unloading) {
      fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
    } else {
      this.http.post(url, {}, this.silent).subscribe({ error: () => {} });
    }
  }

  private stopTimers() {
    [this.heartbeat, this.waitPoll, this.rollCallPoll].forEach(t => t && clearInterval(t));
    this.heartbeat = this.waitPoll = this.rollCallPoll = null;
  }

  /** Identifiant propre à ce navigateur : reconnecté, l'invité garde la même présence. */
  private loadSession(): string {
    const existing = this.readStorage(SESSION_KEY);
    if (existing && /^[A-Za-z0-9-]{8,64}$/.test(existing)) return existing;
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const session = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    this.writeStorage(SESSION_KEY, session);
    return session;
  }

  private readStorage(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  private writeStorage(key: string, value: string) {
    try { localStorage.setItem(key, value); } catch { /* navigation privée : identifiant valable pour cette page */ }
  }
}
