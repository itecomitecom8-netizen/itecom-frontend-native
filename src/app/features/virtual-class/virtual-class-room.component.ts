import { Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { HttpClient, HttpContext } from '@angular/common/http';
import { SILENT_ERRORS } from '../../core/interceptors/error.interceptor';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../../core/services/auth.service';
import { DialogService } from '../../core/services/dialog.service';
import { checkMicrophone, ScreenWakeLock } from './microphone-check';
import { LivePlayerComponent } from './live-player.component';
import { LeaveChoice, LeaveChoiceComponent } from './leave-choice.component';
import { ClassSidePanelComponent } from './class-side-panel.component';
import { StudentFloorComponent } from './student-floor.component';
import { VoiceLink, voiceSocketUrl } from './voice-link';


interface VirtualClass {
  id: number;
  title: string;
  description: string;
  scheduledAt: string;
  /** Démarrage réel (passage « En cours ») : les 2 h comptent à partir de là. */
  startedAt?: string | null;
  durationMinutes: number;
  roomName: string;
  recordingUrl: string | null;
  status: string;
  teacherName: string | null;
  courseTitle: string | null;
}

interface RollCallLine { name: string; email: string; status: 'PRESENT' | 'NO_ANSWER' | 'NOT_CONNECTED'; answeredAt: string | null; }

interface RollCall {
  id: number; startedAt: string; expiresAt: string; open: boolean;
  expected: number; present: number; noAnswer: number; notConnected: number; students: RollCallLine[];
}

@Component({
  selector: 'app-virtual-class-room',
  standalone: true,
  imports: [CommonModule, LivePlayerComponent, ClassSidePanelComponent, StudentFloorComponent],
  template: `
    <!-- Fin de séance dans moins de 2 minutes : chrono pour le professeur / l'administrateur -->
    <div *ngIf="isTeacher && endCountdown !== null" class="end-countdown shadow-lg" role="alert" aria-live="assertive">
      <div class="d-flex align-items-center gap-2 mb-1">
        <i class="bi bi-stopwatch fs-4"></i>
        <strong>Fin de la séance</strong>
      </div>
      <div class="end-countdown-time">{{ endCountdownLabel }}</div>
      <div class="small">
        La durée prévue ({{ vc?.durationMinutes }} min) est presque atteinte : la séance se terminera automatiquement.
        <span *ngIf="recording">L'enregistrement sera arrêté et sauvegardé dans l'onglet « Passées ».</span>
      </div>
    </div>

    <div class="fade-in-up">
      <div class="d-flex align-items-center gap-3 mb-3">
        <a href="/virtual-class" class="btn btn-outline-secondary btn-sm" (click)="leave($event)" title="Quitter la salle">
          <i class="bi bi-arrow-left"></i>
        </a>
        <div>
          <h2 class="fw-bold mb-0">{{ vc?.title || 'Classe virtuelle' }}</h2>
          <p class="text-muted mb-0 small">{{ vc?.description }}</p>
        </div>
      </div>

      <div *ngIf="loading" class="text-center py-5">
        <div class="spinner-border text-primary"></div>
      </div>

      <div *ngIf="!loading && vc">
        <div *ngIf="isTeacher && joinNotifications.length > 0" class="alert alert-success d-flex flex-column gap-1 py-2">
          <div *ngFor="let n of joinNotifications"><i class="bi bi-person-check-fill me-2"></i><strong>{{ n }}</strong> a rejoint la session.</div>
        </div>

        <!-- Rappel toutes les 20 minutes : faire l'appel -->
        <div *ngIf="isTeacher && reminderDue && !activeRollCall?.open" class="alert alert-warning d-flex flex-wrap align-items-center gap-2 shadow-sm roll-call-reminder" role="alert">
          <i class="bi bi-exclamation-triangle-fill fs-4"></i>
          <div class="flex-grow-1">
            <div class="fw-bold">Il est temps de faire l'appel</div>
            <div class="small">Vérifiez que tous les étudiants sont bien là : un appel toutes les {{ reminderMinutes }} minutes.</div>
          </div>
          <button class="btn btn-warning fw-semibold" [disabled]="rollCallBusy" (click)="startRollCall()">
            <i class="bi bi-person-raised-hand me-1"></i>Faire l'appel maintenant</button>
          <button class="btn btn-outline-secondary btn-sm" (click)="snoozeReminder()">Dans 5 minutes</button>
        </div>

        <div *ngIf="isTeacher" class="card border-0 shadow-sm mb-3">
          <div class="card-body py-3">
            <div class="d-flex flex-wrap align-items-center gap-3">
              <span class="fw-semibold"><i class="bi bi-person-raised-hand me-2 text-primary"></i>Appel des étudiants</span>
              <button class="btn btn-sm btn-primary" [disabled]="rollCallBusy || activeRollCall?.open" (click)="startRollCall()">
                <span *ngIf="rollCallBusy" class="spinner-border spinner-border-sm me-1"></span>
                <i *ngIf="!rollCallBusy" class="bi bi-bell me-1"></i>Faire l'appel</button>
              <span *ngIf="!activeRollCall?.open" class="small text-muted"><i class="bi bi-alarm me-1"></i>Prochain rappel dans {{ nextReminderLabel }}</span>
              <span *ngIf="activeRollCall?.open" class="small text-muted"><i class="bi bi-hourglass-split me-1"></i>Appel en cours : {{ rollCallSecondsLeft }} s pour répondre</span>
            </div>

            <div *ngIf="activeRollCall as rc" class="mt-3">
              <div class="d-flex flex-wrap gap-2 mb-2 small">
                <span class="status-badge ok">{{ rc.present }} présent(s)</span>
                <span class="status-badge warn">{{ rc.noAnswer }} connecté(s) sans réponse</span>
                <span class="status-badge danger">{{ rc.notConnected }} non connecté(s)</span>
                <span class="text-muted">sur {{ rc.expected }} étudiant(s) · appel de {{ rc.startedAt | date:'HH:mm' }}</span>
                <button *ngIf="!rc.open" type="button" class="btn btn-link btn-sm p-0 ms-auto" (click)="activeRollCall = null">Masquer</button>
              </div>
              <div class="d-flex flex-wrap gap-2">
                <span *ngFor="let l of rc.students" class="badge border py-2 px-3 d-flex align-items-center gap-1"
                      [ngClass]="l.status === 'PRESENT' ? 'bg-success-subtle text-success-emphasis' : l.status === 'NO_ANSWER' ? 'bg-warning-subtle text-warning-emphasis' : 'bg-light text-muted'"
                      [title]="l.status === 'PRESENT' ? 'A répondu à ' + (l.answeredAt | date:'HH:mm:ss') : l.status === 'NO_ANSWER' ? 'Connecté, sans réponse' : 'Pas connecté'">
                  <i class="bi" [ngClass]="l.status === 'PRESENT' ? 'bi-check-circle-fill' : l.status === 'NO_ANSWER' ? 'bi-question-circle' : 'bi-x-circle'"></i>{{ l.name || l.email }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="row g-3">
          <div class="col-lg-8 col-xl-9">
            <!-- Scène : ce que tout le monde regarde -->
            <div class="stage">
              <!-- Professeur qui diffuse : aperçu de ce que voient les étudiants (sans le son, pour éviter l'écho) -->
              <video #preview [hidden]="!recording" class="stage-video" muted playsinline autoplay></video>
              <!-- Étudiants, et animateurs qui ne diffusent pas : le direct -->
              <app-live-player *ngIf="!isTeacher || liveByOther" [statusUrl]="'/api/virtual-classes/' + vc.id + '/live'"
                               [forceMute]="studentSpeaking || voiceReady"></app-live-player>
              <!-- Professeur pas encore en direct -->
              <div *ngIf="isTeacher && !recording && !liveByOther" class="stage-idle">
                <i class="bi bi-broadcast display-5 mb-2"></i>
                <div class="fw-semibold fs-5">Lancez le cours</div>
                <div class="small opacity-75 mb-3 text-center px-3">
                  Partagez votre écran (diapositives, documents) ou votre caméra. Les étudiants vous voient et vous entendent
                  avec 10 à 20 s de décalage ; le cours est enregistré en même temps.
                </div>
                <div class="d-flex flex-wrap gap-2 justify-content-center">
                  <button class="btn btn-danger" [disabled]="uploading" (click)="startBroadcast('screen')">
                    <i class="bi bi-display me-1"></i>Partager mon écran</button>
                  <button class="btn btn-outline-light" [disabled]="uploading" (click)="startBroadcast('camera')">
                    <i class="bi bi-camera-video me-1"></i>Ma caméra</button>
                </div>
              </div>
            </div>

            <!-- Étudiant : lever la main, puis parler au professeur -->
            <app-student-floor *ngIf="!isTeacher" [apiBase]="'/api/virtual-classes/' + vc.id" [voiceUrl]="studentVoiceUrl"
                               (speakingChange)="studentSpeaking = $event"></app-student-floor>

            <!-- Barre d'outils (animateurs) -->
            <div *ngIf="isTeacher" class="toolbar">
              <ng-container *ngIf="recording">
                <span class="badge bg-danger me-1"><i class="bi bi-broadcast me-1"></i>EN DIRECT</span>
                <button class="tool" [class.on]="broadcastSource === 'screen'" [disabled]="switchingSource"
                        (click)="broadcastSource === 'screen' ? null : switchSource('screen')" title="Partager l'écran">
                  <i class="bi bi-display"></i><span>Écran</span></button>
                <button class="tool" [class.on]="broadcastSource === 'camera'" [disabled]="switchingSource"
                        (click)="broadcastSource === 'camera' ? null : switchSource('camera')" title="Caméra">
                  <i class="bi bi-camera-video"></i><span>Caméra</span></button>
                <button class="tool" [class.off]="!micOn" (click)="toggleMic()" [title]="micOn ? 'Couper le micro' : 'Activer le micro'">
                  <i class="bi" [ngClass]="micOn ? 'bi-mic-fill' : 'bi-mic-mute-fill'"></i>
                  <span>{{ micOn ? 'Micro' : 'Micro coupé' }}</span>
                  <span class="mic-level"><span [style.width.%]="micOn ? micLevel * 100 : 0"></span></span>
                </button>
                <button class="tool danger" (click)="confirmStopRecording()" title="Arrêter la diffusion">
                  <i class="bi bi-stop-circle"></i><span>Arrêter</span></button>
              </ng-container>
              <!-- Hors diffusion : micro de la conférence audio -->
              <button *ngIf="!recording" class="tool" [class.off]="!micOn" (click)="toggleMic()" [title]="micOn ? 'Couper le micro' : 'Activer le micro'">
                <i class="bi" [ngClass]="micOn ? 'bi-mic-fill' : 'bi-mic-mute-fill'"></i>
                <span>{{ micOn ? 'Micro' : 'Micro coupé' }}</span></button>
              <button *ngIf="voiceBlocked" class="tool" (click)="unlockVoice()" title="Le navigateur attend un clic pour jouer le son">
                <i class="bi bi-volume-up-fill text-warning"></i><span>Activer le son</span></button>
              <span *ngIf="!recording && liveByOther" class="badge bg-danger"><i class="bi bi-broadcast me-1"></i>EN DIRECT · {{ liveBy }}</span>
              <button *ngIf="floorCanManage" class="tool" [class.on]="hands.length > 0" (click)="showHands = !showHands" title="Mains levées">
                <i class="bi bi-hand-index-thumb"></i><span>Mains <span *ngIf="hands.length" class="badge bg-warning text-dark">{{ hands.length }}</span></span></button>
              <button *ngIf="canMute" class="tool" [class.on]="allMuted" (click)="toggleAllMics()"
                      [title]="allMuted ? 'Réactiver les micros de tous les étudiants' : 'Couper les micros de tous les étudiants'">
                <i class="bi" [class.bi-mic-mute-fill]="allMuted" [class.bi-mic]="!allMuted"></i>
                <span>{{ allMuted ? 'Micros coupés' : 'Couper les micros' }}</span></button>
              <button class="tool" [disabled]="rollCallBusy || activeRollCall?.open" (click)="startRollCall()" title="Faire l'appel">
                <i class="bi bi-person-raised-hand"></i><span>Appel</span></button>
              <span class="flex-grow-1"></span>
              <span *ngIf="switchingSource" class="small text-light opacity-75"><span class="spinner-border spinner-border-sm me-1"></span>Changement…</span>
              <span *ngIf="recording && lastSavedAt" class="small text-light opacity-75" title="Le cours est envoyé à la plateforme en continu">
                <i class="bi bi-cloud-check me-1"></i>{{ lastSavedAt | date:'HH:mm:ss' }}
                <span *ngIf="chunksLeft > 2" class="text-warning ms-1">({{ chunksLeft }} en attente)</span>
              </span>
              <button *ngIf="hasSomethingRecorded && !uploading && !ending && canControl" class="tool" (click)="discardRecording()"
                      [disabled]="discarding" title="Supprimer l'enregistrement">
                <i class="bi bi-trash3"></i><span>Supprimer</span></button>
              <button *ngIf="canControl" class="tool end" (click)="endSession()" [disabled]="ending" title="Terminer la séance">
                <span *ngIf="ending" class="spinner-border spinner-border-sm"></span>
                <i *ngIf="!ending" class="bi bi-box-arrow-right"></i><span>Terminer</span></button>
            </div>
            <!-- Prise de parole : étudiant qui parle, mains levées -->
            <div *ngIf="isTeacher && (floorCanManage || (canMute && speaker)) && (speaker || (showHands && hands.length) || (hands.length && !speaker))" class="hands-bar">
              <div *ngIf="speaker" class="d-flex flex-wrap align-items-center gap-2 mb-1">
                <span class="rec-dot"></span>
                <strong>{{ speaker.name }}</strong><span class="small">a la parole</span>
                <span *ngIf="!voiceReady" class="small text-muted"><span class="spinner-border spinner-border-sm me-1"></span>en attente de son micro…</span>
                <span *ngIf="voiceReady" class="mic-level dark"><span [style.width.%]="speakerLevel * 100"></span></span>
                <span *ngIf="!recording" class="small text-warning">Vous ne diffusez pas : vous seul(e) l'entendez.</span>
                <span *ngIf="isStudentMuted(speaker.key)" class="badge bg-secondary"><i class="bi bi-mic-mute-fill me-1"></i>micro coupé</span>
                <button *ngIf="canMute" class="btn btn-sm ms-auto"
                        [class.btn-outline-secondary]="!isStudentMuted(speaker.key)" [class.btn-success]="isStudentMuted(speaker.key)"
                        (click)="toggleStudentMic(speaker.key)">
                  <i class="bi me-1" [class.bi-mic-mute]="!isStudentMuted(speaker.key)" [class.bi-mic]="isStudentMuted(speaker.key)"></i>
                  {{ isStudentMuted(speaker.key) ? 'Réactiver son micro' : 'Couper son micro' }}</button>
                <button *ngIf="floorCanManage" class="btn btn-sm btn-outline-danger" [class.ms-auto]="!canMute" (click)="revokeFloor()"><i class="bi bi-x-circle me-1"></i>Retirer la parole</button>
              </div>
              <ng-container *ngIf="floorCanManage">
              <div *ngFor="let h of hands" class="d-flex align-items-center gap-2 py-1">
                <i class="bi bi-hand-index-thumb-fill text-warning"></i>
                <span class="flex-grow-1">{{ h.name }}</span>
                <span class="small text-muted">{{ h.raisedAt | date:'HH:mm' }}</span>
                <button class="btn btn-sm btn-success" [disabled]="!!speaker" (click)="grantFloor(h.key)"
                        [title]="speaker ? 'Retirez d’abord la parole à ' + speaker.name : ''">
                  <i class="bi bi-mic me-1"></i>Donner la parole</button>
              </div>
              </ng-container>
            </div>

            <p *ngIf="isTeacher && !recording && liveByOther" class="small text-muted mt-2 mb-0">
              Seul(e) {{ liveBy }} peut arrêter la diffusion ou terminer la séance avant la fin prévue.
            </p>

        <div *ngIf="uploadSuccess" class="alert alert-success">
          <i class="bi bi-check-circle me-2"></i>Cours enregistré dans la plateforme. Vous le retrouverez dans l'onglet « Passées » des Classes virtuelles une fois la séance terminée.
        </div>
        <div *ngIf="uploading && !recording" class="alert alert-warning d-flex gap-2 align-items-center">
          <span class="spinner-border spinner-border-sm"></span>
          <span>Envoi de la fin du cours<span *ngIf="chunksLeft"> : encore {{ chunksLeft }} morceau(x) d'1 s</span>.
            <strong>Ne fermez pas cette page.</strong></span>
        </div>
        <div *ngIf="uploadError" class="alert alert-danger">
          <i class="bi bi-exclamation-circle me-2"></i>{{ uploadError }}
          <div *ngIf="unsentRecording" class="d-flex flex-wrap gap-2 mt-2">
            <button class="btn btn-sm btn-danger" [disabled]="uploading" (click)="retryUpload()">
              <i class="bi bi-arrow-repeat me-1"></i>Réessayer l'envoi
            </button>
            <button class="btn btn-sm btn-outline-danger" (click)="downloadRecording()">
              <i class="bi bi-download me-1"></i>Télécharger une copie sur cet ordinateur
            </button>
          </div>
        </div>

        <div *ngIf="offline" class="alert alert-danger d-flex gap-2" role="alert">
          <i class="bi bi-wifi-off"></i>
          <span>Connexion internet perdue. Restez sur cette page : le cours reprend automatiquement dès le retour du réseau.</span>
        </div>

          </div>

          <!-- Chat et participants, à côté de la vidéo -->
          <div class="col-lg-4 col-xl-3">
            <app-class-side-panel [apiBase]="'/api/virtual-classes/' + vc.id" [myName]="myName"></app-class-side-panel>
          </div>
        </div>

      </div>
    </div>
  `,
  styles: [`
    .end-countdown {
      position: fixed; left: 20px; bottom: 20px; z-index: 2000; width: 300px;
      background: #b91c1c; color: #fff; border-radius: 14px; padding: 14px 16px;
      animation: pulse-end 1s ease-in-out infinite alternate;
    }
    .end-countdown-time { font-size: 2.4rem; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1.1; margin-bottom: 4px; }
    @keyframes pulse-end { from { box-shadow: 0 0 0 0 rgba(185,28,28,.6); } to { box-shadow: 0 0 0 10px rgba(185,28,28,0); } }
    .roll-call-reminder { position: sticky; top: 72px; z-index: 5; border-left: 6px solid #b4690e; }
    .stage { position: relative; background: #000; border-radius: 12px; overflow: hidden; min-height: 320px; }
    .stage-video { width: 100%; max-height: 72vh; display: block; background: #000; object-fit: contain; }
    .stage-idle { min-height: 360px; display: flex; flex-direction: column; align-items: center; justify-content: center; color: #fff;
      background: linear-gradient(135deg, #0b2a6f, #1d4ed8); }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; background: #1e293b; color: #fff;
      border-radius: 12px; padding: 8px 10px; margin-top: 8px; }
    .tool { display: flex; flex-direction: column; align-items: center; gap: 2px; min-width: 64px; border: 0; border-radius: 8px;
      background: transparent; color: #e2e8f0; padding: 4px 8px; font-size: .72rem; }
    .tool i { font-size: 1.25rem; }
    .tool:hover:not(:disabled) { background: rgba(255,255,255,.1); }
    .tool.on { background: rgba(59,130,246,.35); color: #fff; }
    .tool.danger { color: #fca5a5; }
    .tool.end { background: #dc2626; color: #fff; }
    .tool:disabled { opacity: .5; }
    .tool.off { color: #fca5a5; }
    .mic-level { display: inline-block; width: 44px; height: 4px; background: rgba(255,255,255,.2); border-radius: 2px; overflow: hidden; }
    .mic-level span { display: block; height: 100%; background: #22c55e; transition: width .1s; }
    .mic-level.dark { width: 90px; height: 8px; background: #e2e8f0; }
    .hands-bar { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px 12px; margin-top: 8px; }
    .rec-dot { width: 10px; height: 10px; border-radius: 50%; background: #dc2626; animation: blink 1s infinite; }
    @keyframes blink { 50% { opacity: .3; } }
  `]
})
export class VirtualClassRoomComponent implements OnInit, OnDestroy {
  @ViewChild('preview', { static: false }) preview?: ElementRef<HTMLVideoElement>;

  vc: VirtualClass | null = null;
  loading = true;
  recording = false;
  uploading = false;
  uploadSuccess = false;
  uploadError = '';
  connectedParticipants: { id: string; name: string }[] = [];
  private participantsPoll: ReturnType<typeof setInterval> | null = null;
  /** Qui diffuse le cours en ce moment (animateurs : un autre que moi → je regarde le direct). */
  liveBy: string | null = null;
  liveByOther = false;

  /** Arrêter, terminer, supprimer : réservé à celui qui diffuse tant que la durée prévue n'est pas atteinte. */
  /** Nom de la personne connectée (ses messages sont mis en évidence dans le chat). */
  get myName(): string {
    const u = this.authService.currentUser;
    return u ? `${u.firstName} ${u.lastName}`.trim() : '';
  }

  get canControl(): boolean {
    return !this.liveByOther || (this.endAt > 0 && Date.now() >= this.endAt);
  }
  joinNotifications: string[] = [];
  offline = !navigator.onLine;
  private readonly wakeLock = new ScreenWakeLock();
  ending = false;

  // Présence : une connexion enregistrée côté serveur, confirmée toutes les 30 s
  private attendanceId: number | null = null;
  private attendanceHeartbeat: ReturnType<typeof setInterval> | null = null;
  private static readonly HEARTBEAT_MS = 30000;

  // Appel : rappel au professeur toutes les 20 minutes, réponse « Je suis présent » des étudiants
  readonly reminderMinutes = 20;
  reminderDue = false;
  nextReminderAt = 0;
  activeRollCall: RollCall | null = null;
  rollCallBusy = false;
  private now = Date.now();
  private reminderTicker: ReturnType<typeof setInterval> | null = null;
  private rollCallPoll: ReturnType<typeof setInterval> | null = null;
  private studentCallPoll: ReturnType<typeof setInterval> | null = null;
  private answeringCallId: number | null = null;

  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];

  // Diffusion et sauvegarde : un morceau toutes les 2 s, dans l'ordre, renvoyé en cas de coupure
  /** Morceaux d'1 s : le direct suit le professeur de plus près (moins de retard pour les étudiants). */
  private static readonly CHUNK_MS = 1000;
  private chunkSeq = 0;
  private chunkQueue: { seq: number; blob: Blob }[] = [];
  private chunkSending = false;
  /** Le serveur n'a pas pu suivre les morceaux : à la fin, la vidéo complète est envoyée d'un coup. */
  private chunkFailed = false;
  /** Erreurs serveur d'affilée sur l'envoi des morceaux. */
  private chunkServerErrors = 0;
  private chunkWaiters: (() => void)[] = [];
  lastSavedAt: Date | null = null;

  // Fin automatique : à l'heure prévue + durée (ou, séance lancée après cette heure, à l'entrée + durée)
  private static readonly WARN_BEFORE_END_MS = 2 * 60 * 1000;
  private endAt = 0;
  private endTicker: ReturnType<typeof setInterval> | null = null;
  private autoEnded = false;
  /** Secondes restantes, affichées dans le chrono des 2 dernières minutes ; null en dehors. */
  endCountdown: number | null = null;

  get endCountdownLabel(): string {
    const s = Math.max(0, this.endCountdown ?? 0);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  private displayStream: MediaStream | null = null;
  private micStream: MediaStream | null = null;
  private recordingAudioCtx: AudioContext | null = null;

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private http: HttpClient,
    public authService: AuthService,
    private dialogs: DialogService
  ) {}

  get isTeacher(): boolean {
    return this.authService.isTeacher || this.authService.isAdmin;
  }

  ngOnInit() {
    const id = this.route.snapshot.paramMap.get('id');
    this.http.get<VirtualClass>(`/api/virtual-classes/${id}`).subscribe({
      next: (data) => {
        this.vc = data;
        this.loading = false;
        // Présence, appels et (professeur) liste des participants dès l'arrivée dans la salle
        this.joinAttendance();
        this.startRollCallTimers();
        this.wakeLock.start();
        if (this.isTeacher) {
          this.refreshParticipants();
          this.refreshLive();
          this.participantsPoll = setInterval(() => { this.refreshParticipants(); this.refreshLive(); this.refreshDuration(); }, 10_000);
          this.refreshFloor();
          this.floorTimer = setInterval(() => this.refreshFloor(), 2500);
        }
        this.startEndTimer();
      },
      error: () => { this.loading = false; }
    });
  }

  /**
   * Si l'enseignant ferme l'onglet/le navigateur pendant un enregistrement,
   * la page est déchargée immédiatement : onstop() ne se déclenche jamais
   * et l'enregistrement est perdu sans avertissement. On bloque donc la
   * fermeture tant que l'enregistrement est en cours ou en cours d'envoi.
   */
  @HostListener('window:beforeunload', ['$event'])
  beforeUnload(event: BeforeUnloadEvent) {
    // Dernier morceau envoyé tout de suite : on perd au plus quelques secondes si la page se ferme
    if (this.recording && this.mediaRecorder?.state === 'recording') this.mediaRecorder.requestData();
    this.leaveAttendance(true);
    if (this.recording || this.uploading || this.unsentRecording) {
      event.preventDefault();
      event.returnValue = '';
    }
  }

  @HostListener('window:offline')
  onOffline() { this.offline = true; }

  /** Réseau revenu : si la visio n'a pas tenu le coup, on la relance sans que personne ait à cliquer. */
  @HostListener('window:online')
  onOnline() {
    this.offline = false;
    this.sendChunks();
  }


  ngOnDestroy() {
    this.wakeLock.stop();
    if (this.endTicker) clearInterval(this.endTicker);
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }
    this.displayStream?.getTracks().forEach(t => t.stop());
    if (this.participantsPoll) clearInterval(this.participantsPoll);
    if (this.floorTimer) clearInterval(this.floorTimer);
    if (this.micMeterTimer) clearInterval(this.micMeterTimer);
    this.stopHostVoice();
    this.micStream?.getTracks().forEach(t => t.stop());
    this.cameraStream?.getTracks().forEach(t => t.stop());
    this.stopRollCallTimers();
    this.leaveAttendance();
  }

  // --- Appel ---

  get nextReminderLabel(): string {
    const s = Math.max(0, Math.round((this.nextReminderAt - this.now) / 1000));
    return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  }

  get rollCallSecondsLeft(): number {
    return this.activeRollCall ? Math.max(0, Math.round((new Date(this.activeRollCall.expiresAt).getTime() - this.now) / 1000)) : 0;
  }

  /** Démarre le rappel (professeur) ou l'écoute des appels (étudiant) une fois dans la salle. */
  private startRollCallTimers() {
    if (this.isTeacher) {
      if (this.reminderTicker) return;
      this.nextReminderAt = Date.now() + this.reminderMinutes * 60_000;
      this.reminderTicker = setInterval(() => {
        this.now = Date.now();
        if (!this.reminderDue && !this.activeRollCall?.open && this.now >= this.nextReminderAt) this.raiseReminder();
      }, 1000);
    } else if (!this.studentCallPoll) {
      this.checkStudentRollCall();
      this.studentCallPoll = setInterval(() => this.checkStudentRollCall(), 15_000);
    }
  }

  private stopRollCallTimers() {
    [this.reminderTicker, this.rollCallPoll, this.studentCallPoll].forEach(t => t && clearInterval(t));
    this.reminderTicker = this.rollCallPoll = this.studentCallPoll = null;
  }

  /** Avertissement : bandeau, son et notification du navigateur si l'onglet n'est pas affiché. */
  private raiseReminder() {
    this.reminderDue = true;
    this.beep();
    this.dialogs.toast('Rappel : faites l\'appel pour vérifier que tout le monde est là.', 'warning', 8000);
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      new Notification('ITECOM — Faire l\'appel', { body: `${this.vc?.title ?? 'Classe virtuelle'} : vérifiez que tous les étudiants sont là.` });
    }
  }

  snoozeReminder() {
    this.reminderDue = false;
    this.nextReminderAt = Date.now() + 5 * 60_000;
  }

  startRollCall() {
    if (!this.vc || this.rollCallBusy) return;
    // Autorise les notifications du navigateur pour les prochains rappels (onglet en arrière-plan)
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    this.rollCallBusy = true;
    this.http.post<RollCall>(`/api/teacher/virtual-classes/${this.vc.id}/roll-calls`, {}).subscribe({
      next: rc => {
        this.rollCallBusy = false;
        this.activeRollCall = rc;
        this.reminderDue = false;
        this.nextReminderAt = Date.now() + this.reminderMinutes * 60_000;
        this.dialogs.toast('Appel lancé : les étudiants connectés doivent confirmer leur présence.', 'info');
        if (this.rollCallPoll) clearInterval(this.rollCallPoll);
        this.rollCallPoll = setInterval(() => this.refreshRollCall(), 4000);
      },
      error: err => { this.rollCallBusy = false; this.dialogs.toast(err.error?.message || 'Impossible de lancer l\'appel.', 'danger'); }
    });
  }

  private refreshRollCall() {
    if (!this.vc || !this.activeRollCall) return;
    this.http.get<RollCall>(`/api/teacher/virtual-classes/${this.vc.id}/roll-calls/${this.activeRollCall.id}`,
      { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: rc => {
        this.activeRollCall = rc;
        if (!rc.open && this.rollCallPoll) {
          clearInterval(this.rollCallPoll);
          this.rollCallPoll = null;
          const missing = rc.noAnswer + rc.notConnected;
          this.dialogs.toast(missing ? `Appel terminé : ${rc.present} présent(s), ${missing} sans réponse.` : 'Appel terminé : tout le monde est là.',
            missing ? 'warning' : 'success', 6000);
        }
      },
      error: () => {}
    });
  }

  /** Étudiant : si un appel est ouvert, demande « Je suis présent ». */
  private checkStudentRollCall() {
    if (!this.vc || this.answeringCallId) return;
    const classId = this.vc.id;
    this.http.get<{ id: number; secondsLeft: number } | null>(`/api/virtual-classes/${classId}/roll-calls/active`,
      { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: call => {
        if (!call || this.answeringCallId) return;
        this.answeringCallId = call.id;
        this.beep();
        this.dialogs.alert({
          title: 'Appel du professeur', icon: 'bi-person-raised-hand', tone: 'warning', confirmText: 'Je suis présent',
          message: `Confirmez votre présence dans les ${Math.ceil(call.secondsLeft / 60)} minute(s). Sans réponse, vous serez noté(e) absent(e) à cet appel.`
        }).then(() => {
          this.http.post(`/api/virtual-classes/${classId}/roll-calls/${call.id}/answer`, {}).subscribe({
            next: () => { this.answeringCallId = null; this.dialogs.toast('Présence confirmée.'); },
            error: err => { this.answeringCallId = null; this.dialogs.toast(err.error?.message || 'Présence non enregistrée.', 'danger'); }
          });
        });
      },
      error: () => {}
    });
  }

  /** Court signal sonore pour attirer l'attention. */
  private beep() {
    try {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.6);
      osc.onended = () => ctx.close();
    } catch { /* son indisponible : le bandeau suffit */ }
  }

  // --- Présence ---

  private joinAttendance() {
    if (!this.vc || this.attendanceId) return;
    const classId = this.vc.id;
    this.http.post<{ attendanceId: number }>(`/api/virtual-classes/${classId}/attendance/join`, {},
      { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: r => {
        this.attendanceId = r.attendanceId;
        this.attendanceHeartbeat = setInterval(() => {
          if (!this.attendanceId) return;
          this.http.post(`/api/virtual-classes/${classId}/attendance/${this.attendanceId}/heartbeat`, {},
            { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({ error: () => {} });
        }, VirtualClassRoomComponent.HEARTBEAT_MS);
      },
      error: () => {}
    });
  }

  /** @param unloading page en cours de fermeture : envoi en keepalive pour que la requête aboutisse. */
  private leaveAttendance(unloading = false) {
    if (this.attendanceHeartbeat) { clearInterval(this.attendanceHeartbeat); this.attendanceHeartbeat = null; }
    if (!this.vc || !this.attendanceId) return;
    const url = `/api/virtual-classes/${this.vc.id}/attendance/${this.attendanceId}/leave`;
    this.attendanceId = null;
    if (unloading) {
      const token = this.authService.getToken();
      fetch(url, { method: 'POST', keepalive: true, headers: token ? { Authorization: `Bearer ${token}` } : {} }).catch(() => {});
    } else {
      this.http.post(url, {}, { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({ error: () => {} });
    }
  }

  /** Professeur : étudiants connectés en ce moment (présence envoyée toutes les 30 s par chacun). */
  private refreshParticipants() {
    if (!this.vc) return;
    this.http.get<{ name: string; role: string }[]>(
      `/api/virtual-classes/${this.vc.id}/participants`, { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: list => {
        const before = new Set(this.connectedParticipants.map(p => p.id));
        this.connectedParticipants = (list || []).filter(p => p.name !== this.myName).map(p => ({ id: p.name, name: p.name }));
        if (before.size || this.participantsLoaded) {
          this.connectedParticipants.filter(p => !before.has(p.id)).forEach(p => this.notifyJoin(p.name));
        }
        this.participantsLoaded = true;
      },
      error: () => {}
    });
  }
  private participantsLoaded = false;

  private refreshLive() {
    if (!this.vc) return;
    this.http.get<{ by: string | null; byOther: boolean }>(`/api/virtual-classes/${this.vc.id}/live`,
      { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: r => { this.liveBy = r.by; this.liveByOther = !this.recording && !!r.byOther; },
      error: () => {}
    });
  }

  private notifyJoin(name: string) {
    this.joinNotifications.push(name);
    setTimeout(() => {
      this.joinNotifications = this.joinNotifications.filter(n => n !== name);
    }, 5000);
  }

  private cameraStream: MediaStream | null = null;

  // ── Micro du professeur et prise de parole des étudiants ─────────────────
  micOn = true;
  micLevel = 0;
  private micMeterTimer: ReturnType<typeof setInterval> | null = null;
  private recordingDest: MediaStreamAudioDestinationNode | null = null;
  /** Étudiant (cette page) en train de parler : son direct est coupé. */
  studentSpeaking = false;
  hands: { key: string; name: string; raisedAt: number }[] = [];
  speaker: { key: string; name: string } | null = null;
  floorCanManage = false;
  showHands = false;
  /** Professeur de la séance ou administrateur : peut couper les micros des étudiants. */
  canMute = false;
  allMuted = false;
  mutedKeys = new Set<string>();
  /** Étudiants réactivés un par un après « Couper tous les micros » (suivi local, le serveur fait foi). */
  private unmutedSinceAll = new Set<string>();
  voiceReady = false;
  speakerLevel = 0;
  private floorTimer: ReturnType<typeof setInterval> | null = null;
  private hostVoice: VoiceLink | null = null;
  private broadcastMicGain: GainNode | null = null;
  private hostVoiceMic: MediaStream | null = null;
  private hostVoiceStarting = false;
  private hostVoiceForRec = false;
  private voiceErrorShown = false;
  private lastHandCount = 0;

  readonly studentVoiceUrl = () => voiceSocketUrl(this.vc!.id, { token: this.authService.getToken() || '' });

  toggleMic() {
    this.micOn = !this.micOn;
    this.micStream?.getAudioTracks().forEach(t => t.enabled = this.micOn);
    this.hostVoiceMic?.getAudioTracks().forEach(t => t.enabled = this.micOn);
    this.hostVoice?.resumePlayback();
    this.dialogs.toast(this.micOn ? 'Micro activé : les étudiants vous entendent.' : 'Micro coupé : les étudiants ne vous entendent plus.',
      this.micOn ? 'success' : 'warning');
  }

  /** Niveau du micro (barre verte) pour vérifier que la voix passe. */
  private startMicMeter() {
    if (this.micMeterTimer) clearInterval(this.micMeterTimer);
    const ctx = this.recordingAudioCtx;
    if (!ctx || !this.micStream) return;
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(this.micStream).connect(an);
    const data = new Uint8Array(an.fftSize);
    this.micMeterTimer = setInterval(() => {
      an.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
      this.micLevel = Math.min(1, peak * 1.5);
      if (this.hostVoice) this.speakerLevel = Math.min(1, this.hostVoice.remoteLevel * 1.5);
      // Anti-écho : la voix de l'étudiant sort des haut-parleurs et revient dans ce micro ; elle est déjà
      // ajoutée telle quelle au cours, donc pendant qu'il parle le micro est baissé (sinon la classe l'entend deux fois)
      if (this.broadcastMicGain) {
        const duck = this.hostVoice?.remoteActive ? 0.08 : 1;
        this.broadcastMicGain.gain.setTargetAtTime(duck, ctx.currentTime, duck < 1 ? 0.03 : 0.25);
      }
    }, 50);
  }

  /** Mains levées et prise de parole (animateurs), toutes les 2,5 s. */
  private refreshFloor() {
    if (!this.vc) return;
    this.http.get<{ hands: { key: string; name: string; raisedAt: number }[]; speaker: { key: string; name: string } | null; canManage: boolean;
                    canMute?: boolean; allMuted?: boolean; muted?: string[] }>(
      `/api/virtual-classes/${this.vc.id}/floor`, { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: f => {
        this.floorCanManage = f.canManage;
        this.canMute = !!f.canMute;
        this.allMuted = !!f.allMuted;
        this.mutedKeys = new Set(f.muted || []);
        this.hands = f.hands || [];
        if (this.hands.length > this.lastHandCount && f.canManage) {
          this.beep();
          this.dialogs.toast(`${this.hands[this.hands.length - 1].name} lève la main.`, 'info', 5000);
        }
        this.lastHandCount = this.hands.length;
        const changed = (f.speaker?.key || null) !== (this.speaker?.key || null);
        this.speaker = f.speaker;
        // Conférence audio : toujours branchée (et rebranchée si la diffusion commence ou s'arrête)
        this.ensureHostVoice();
      },
      error: () => {}
    });
  }

  grantFloor(key: string) {
    if (!this.vc) return;
    this.http.post(`/api/virtual-classes/${this.vc.id}/floor`, {}, { params: { key } }).subscribe({
      next: () => this.refreshFloor(),
      error: () => this.refreshFloor()
    });
  }

  /** Micro de l'étudiant coupé par l'animateur (seul, ou avec tous) : sa voix n'est plus transmise. */
  isStudentMuted(key: string): boolean {
    return this.mutedKeys.has(key) || (this.allMuted && !this.unmutedSinceAll.has(key));
  }

  /** Couper / réactiver le micro d'un étudiant (professeur de la séance ou administrateur). */
  toggleStudentMic(key: string) {
    if (!this.vc) return;
    const muted = !this.isStudentMuted(key);
    if (muted) { this.mutedKeys.add(key); this.unmutedSinceAll.delete(key); }
    else { this.mutedKeys.delete(key); if (this.allMuted) this.unmutedSinceAll.add(key); }
    this.http.post(`/api/virtual-classes/${this.vc.id}/mute`, {}, { params: { key, muted: String(muted) } }).subscribe({
      next: () => this.refreshFloor(),
      error: e => { this.dialogs.toast(e?.error?.message || 'Impossible de changer ce micro.', 'danger'); this.refreshFloor(); }
    });
  }

  /** Couper / réactiver les micros de tous les étudiants. */
  toggleAllMics() {
    if (!this.vc) return;
    const muted = !this.allMuted;
    this.allMuted = muted;
    this.unmutedSinceAll.clear();
    if (!muted) this.mutedKeys.clear();
    this.http.post(`/api/virtual-classes/${this.vc.id}/mute-all`, {}, { params: { muted: String(muted) } }).subscribe({
      next: () => {
        this.dialogs.toast(muted ? 'Micros de tous les étudiants coupés.' : 'Micros des étudiants réactivés.', muted ? 'warning' : 'success');
        this.refreshFloor();
      },
      error: e => { this.dialogs.toast(e?.error?.message || 'Impossible de changer les micros.', 'danger'); this.refreshFloor(); }
    });
  }

  revokeFloor() {
    if (!this.vc) return;
    this.http.delete(`/api/virtual-classes/${this.vc.id}/floor`).subscribe({ next: () => this.refreshFloor(), error: () => {} });
  }

  /** La conférence est-elle branchée comme il faut (ouverte, et sur la diffusion si elle est en cours) ? */
  private ensureHostVoice() {
    if (!this.vc || this.hostVoiceStarting) return;
    if (this.hostVoice && this.hostVoice.connected && this.hostVoiceForRec === this.recording) return;
    this.stopHostVoice();
    this.startHostVoice();
  }

  /**
   * Conférence audio de la classe : tout le monde s'entend en temps réel (micros ouverts par défaut).
   * Pendant la diffusion, les voix des participants sont aussi ajoutées au cours enregistré.
   */
  private async startHostVoice() {
    if (!this.vc || this.hostVoice) return;
    this.hostVoiceStarting = true;
    this.hostVoiceForRec = this.recording;
    const ctx = this.recording ? this.recordingAudioCtx : null;
    const outputs: AudioNode[] = ctx ? [ctx.destination, ...(this.recordingDest ? [this.recordingDest] : [])] : [];
    const link = new VoiceLink(voiceSocketUrl(this.vc.id, { token: this.authService.getToken() || '' }), ctx || undefined,
      outputs.length ? outputs : undefined);
    this.hostVoice = link;
    this.voiceReady = false;
    try {
      await link.open();
      let mic = this.recording ? this.micStream : null;
      if (!mic) {
        try {
          mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
          mic.getAudioTracks().forEach(t => t.enabled = this.micOn);
          this.hostVoiceMic = mic;
        } catch { mic = null; }
      }
      if (this.hostVoice === link) {
        if (mic) link.sendFrom(mic);
        this.voiceReady = true;
        this.voiceErrorShown = false;
        if (!this.micMeterTimer) this.startMicMeter();
      }
    } catch {
      if (this.hostVoice === link && !this.voiceErrorShown) {
        this.voiceErrorShown = true;
        this.dialogs.toast("La conférence audio n'a pas pu s'ouvrir : nouvel essai automatique.", 'warning', 6000);
      }
    }
    this.hostVoiceStarting = false;
  }

  /** Le navigateur bloque le son de la conférence tant qu'on n'a pas cliqué sur la page. */
  get voiceBlocked(): boolean { return !!this.hostVoice?.playbackBlocked; }
  unlockVoice() { this.hostVoice?.resumePlayback(); }

  private stopHostVoice() {
    this.hostVoice?.close();
    this.hostVoice = null;
    this.hostVoiceMic?.getTracks().forEach(t => t.stop());
    this.hostVoiceMic = null;
    this.voiceReady = false;
    this.speakerLevel = 0;
  }

  /** Source diffusée en ce moment (écran ou caméra). */
  broadcastSource: 'screen' | 'camera' = 'screen';
  switchingSource = false;

  /**
   * Demande l'écran ou la caméra au navigateur. Toujours en tout premier après le clic : Chrome n'autorise
   * le partage d'écran que juste après un geste de l'utilisateur.
   */
  private acquireSource(source: 'screen' | 'camera'): Promise<MediaStream> {
    return source === 'camera'
      ? navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 25, max: 30 } }, audio: false })
      // HD 720p, 15 images/s : texte de l'écran partagé net
      : (navigator.mediaDevices as any).getDisplayMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 15, max: 15 } },
          audio: true
        });
  }

  private sourceError(source: 'screen' | 'camera', e: any): string {
    if (source === 'camera') {
      return "Impossible d'utiliser la caméra (autorisation refusée ou caméra déjà utilisée par une autre application).";
    }
    return e?.name === 'NotAllowedError'
      ? "Partage d'écran annulé ou refusé. Cliquez à nouveau sur « Diffuser mon écran » et choisissez un écran ou une fenêtre."
      : "Ce navigateur ne permet pas de partager l'écran. Utilisez Google Chrome ou Microsoft Edge sur ordinateur.";
  }

  /**
   * Séance pas encore à son heure : fenêtre « Démarrer maintenant ? » (pour tous, administrateurs compris).
   * Oui : la séance passe « En cours » avant l'heure (confirmation envoyée au serveur).
   */
  private async confirmEarlyStart(message?: string): Promise<boolean> {
    const ok = await this.dialogs.confirm({
      title: 'Le cours n\'a pas encore commencé',
      message: message || 'Ce cours n\'est pas encore à son heure. Voulez-vous le démarrer maintenant ?',
      icon: 'bi-clock',
      confirmText: 'Démarrer maintenant',
      cancelText: 'Attendre l\'heure'
    });
    if (!ok || !this.vc) return false;
    try {
      await firstValueFrom(this.http.put(`/api/teacher/virtual-classes/${this.vc.id}/status`, {},
        { params: { status: 'ONGOING', early: 'true' } }));
      this.vc.status = 'ONGOING';
      // Démarré maintenant : les 2 h comptent à partir d'ici
      this.vc.startedAt = new Date().toISOString();
      if (this.endTicker) clearInterval(this.endTicker);
      this.startEndTimer();
      return true;
    } catch {
      return false;
    }
  }

  /** Attend que l'écran ou la caméra produise une image (au plus timeoutMs), sans rien afficher. */
  private firstVideoFrame(stream: MediaStream, timeoutMs: number): Promise<void> {
    const tracks = stream.getVideoTracks();
    if (!tracks.length) return Promise.resolve();
    return new Promise<void>(resolve => {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.srcObject = new MediaStream(tracks);
      let done = false;
      const finish = () => { if (done) return; done = true; v.pause(); v.srcObject = null; resolve(); };
      setTimeout(finish, timeoutMs);
      const anyV = v as any;
      if (typeof anyV.requestVideoFrameCallback === 'function') anyV.requestVideoFrameCallback(() => finish());
      else v.addEventListener('loadeddata', () => finish(), { once: true });
      v.play().catch(() => finish());
    });
  }

  /** Professeur : lance le cours en direct depuis son écran ou sa caméra (micro vérifié ensuite). */
  async startBroadcast(source: 'screen' | 'camera') {
    if (this.recording || this.uploading) return;
    this.uploadError = '';
    let stream: MediaStream;
    try {
      stream = await this.acquireSource(source);
    } catch (e: any) {
      this.uploadError = this.sourceError(source, e);
      return;
    }
    const micOk = await checkMicrophone(this.dialogs);
    if (!micOk) {
      const go = await this.dialogs.confirm({
        title: 'Diffuser sans micro ?',
        message: 'Votre micro ne fonctionne pas : les étudiants verront le cours mais ne vous entendront pas.',
        icon: 'bi-mic-mute', tone: 'warning', confirmText: 'Diffuser quand même', cancelText: 'Annuler'
      });
      if (!go) { stream.getTracks().forEach(t => t.stop()); return; }
    }
    await this.startRecording(stream, source);
  }

  /**
   * Pendant le direct : passer de la caméra à l'écran (ou l'inverse). La diffusion repart sur la nouvelle source
   * (10 à 20 s de coupure pour les étudiants) ; les deux parties sont réunies dans l'enregistrement du cours.
   */
  async switchSource(source: 'screen' | 'camera') {
    if (!this.recording || this.switchingSource) return;
    let stream: MediaStream;
    try {
      stream = await this.acquireSource(source);
    } catch (e: any) {
      this.dialogs.toast(this.sourceError(source, e), 'danger', 6000);
      return;
    }
    this.switchingSource = true;
    try {
      await this.stopQuietly();
      await this.waitForChunks(20_000);
      await this.startRecording(stream, source);
    } finally {
      this.switchingSource = false;
    }
  }

  /** Arrête l'enregistrement en cours sans le clore côté serveur (changement de source). */
  private stopQuietly(): Promise<void> {
    return new Promise(resolve => {
      const rec = this.mediaRecorder;
      this.displayStream?.getVideoTracks().forEach(t => t.onended = null);
      const release = () => {
        this.displayStream?.getTracks().forEach(t => t.stop());
        this.micStream?.getTracks().forEach(t => t.stop());
        this.micStream = null;
        this.recordingAudioCtx?.close();
        this.recordingAudioCtx = null;
        this.recording = false;
        resolve();
      };
      if (rec && rec.state !== 'inactive') {
        rec.onstop = release;   // le dernier morceau (ondataavailable) part avant onstop
        rec.stop();
      } else {
        release();
      }
    });
  }

  /**
   * @param stream écran ou caméra déjà obtenus (juste après le clic)
   * @return true si l'enregistrement a démarré
   */
  async startRecording(stream: MediaStream, source: 'screen' | 'camera' = 'screen'): Promise<boolean> {
    this.uploadError = '';
    this.uploadSuccess = false;
    this.broadcastSource = source;
    try {
      // 1. Écran (+ audio système si l'utilisateur l'a autorisé) ou caméra, déjà obtenus après le clic
      this.displayStream = stream;

      // Un seul enregistrement à la fois par séance (professeur, admin, DR, DG…) : on réserve avant de commencer
      try {
        const reserve = () => firstValueFrom(this.http.post(`/api/teacher/virtual-classes/${this.vc!.id}/recording/start`, {},
          { context: new HttpContext().set(SILENT_ERRORS, true) }));
        try {
          await reserve();
        } catch (e: any) {
          // Avant l'heure du cours : on demande confirmation, puis la séance démarre et on réessaie
          if (!e?.error?.tooEarly || !(await this.confirmEarlyStart(e.error.message))) throw e?.error?.tooEarly ? { early: true } : e;
          await reserve();
        }
      } catch (e: any) {
        this.displayStream?.getTracks().forEach(t => t.stop());
        this.displayStream = null;
        if (e?.early) return false;   // démarrage avant l'heure refusé par l'utilisateur : rien d'autre à dire
        if (e?.status === 409) this.recordingConflict = true;
        await this.dialogs.alert({
          title: e?.status === 409 ? 'Le cours est déjà enregistré' : "Enregistrement impossible",
          message: e?.error?.message || "L'enregistrement n'a pas pu démarrer. Vérifiez votre connexion puis réessayez.",
          icon: e?.status === 409 ? 'bi-record-circle' : 'bi-exclamation-triangle', tone: e?.status === 409 ? 'info' : 'danger'
        });
        return false;
      }

      // 2. Capturer le microphone de l'appareil connecté
      try {
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      } catch {
        this.micStream = null;
      }

      // 3. Mixer audio système + micro via AudioContext
      this.recordingAudioCtx = new AudioContext();
      const dest = this.recordingAudioCtx.createMediaStreamDestination();
      this.recordingDest = dest;

      const display = this.displayStream!;
      const audioCtx = this.recordingAudioCtx!;

      if (display.getAudioTracks().length > 0) {
        const sysSource = audioCtx.createMediaStreamSource(
          new MediaStream(display.getAudioTracks())
        );
        sysSource.connect(dest);
      }
      if (this.micStream && this.micStream.getAudioTracks().length > 0) {
        const micSource = audioCtx.createMediaStreamSource(this.micStream);
        // Volume du micro dans le cours : baissé pendant qu'un étudiant parle (voir startMicMeter)
        this.broadcastMicGain = audioCtx.createGain();
        micSource.connect(this.broadcastMicGain).connect(dest);
        this.micStream.getAudioTracks().forEach(t => t.enabled = this.micOn);
      }

      // Écran partagé (texte, diapositives) : netteté ; caméra : fluidité
      display.getVideoTracks().forEach(t => { try { (t as any).contentHint = source === 'camera' ? 'motion' : 'detail'; } catch { /* non supporté */ } });
      if (this.preview) {
        this.preview.nativeElement.srcObject = new MediaStream(display.getVideoTracks());
        this.preview.nativeElement.play().catch(() => {});
      }

      // 4. Stream final : vidéo écran + audio mixé
      const combined = new MediaStream([
        ...display.getVideoTracks(),
        ...dest.stream.getAudioTracks()
      ]);

      // 5. Attendre la première image : sinon Chrome peut écrire une vidéo sans piste image (direct impossible)
      await this.firstVideoFrame(display, 3000);

      // 6. Lancer l'enregistrement
      this.recordedChunks = [];
      this.chunkSeq = 0;
      this.chunkQueue = [];
      this.chunkFailed = false;
      this.lastSavedAt = null;
      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : 'video/webm';
      // ~1 Mbit/s au total (≈ 450 Mo par heure) : image claire ; le serveur en tire aussi une version légère
      this.mediaRecorder = new MediaRecorder(combined, {
        mimeType,
        videoBitsPerSecond: 900_000,
        audioBitsPerSecond: 64_000
      });
      this.mediaRecorder.ondataavailable = (e: BlobEvent) => {
        if (e.data.size === 0) return;
        this.recordedChunks.push(e.data);
        this.chunkQueue.push({ seq: this.chunkSeq++, blob: e.data });
        this.sendChunks();
      };
      this.mediaRecorder.onstop = () => this.finishRecording();
      // Partage d'écran arrêté depuis le navigateur : la diffusion s'arrête et le cours est sauvegardé
      display.getVideoTracks()[0].onended = () => {
        if (!this.recording) return;
        this.stopRecording(saved => this.announceSaved(saved,
          "Le partage d'écran a été arrêté, donc la diffusion aussi. "));
      };
      // Un morceau toutes les 2 s : diffusé en direct et sauvegardé au fur et à mesure
      this.mediaRecorder.start(VirtualClassRoomComponent.CHUNK_MS);
      this.recording = true;
      this.startMicMeter();
      // Conférence rebranchée sur la diffusion (les voix des participants entrent dans le cours enregistré)
      this.ensureHostVoice();
      return true;
    } catch (e) {
      this.displayStream?.getTracks().forEach(t => t.stop());
      this.uploadError = "La diffusion n'a pas pu démarrer. Rechargez la page puis réessayez.";
      return false;
    }
  }

  /** Appelé une fois l'enregistrement arrêté ET sauvegardé (true) ou non (false). */
  private stopCallback: ((saved: boolean) => void) | null = null;

  /** Le cours est déjà enregistré par quelqu'un d'autre (professeur sur un autre appareil, admin…). */
  private recordingConflict = false;

  /** Quelque chose a été enregistré dans cette séance (en cours, sauvegardé, ou déjà sur le serveur). */
  get hasSomethingRecorded(): boolean {
    return this.recording || !!this.lastSavedAt || this.uploadSuccess || !!this.vc?.recordingUrl;
  }

  discarding = false;

  /** Supprime ce qui a été enregistré, sans quitter la salle ni arrêter le cours. */
  async discardRecording() {
    if (!this.vc || this.discarding) return;
    const ok = await this.dialogs.confirm({
      title: "Supprimer l'enregistrement ?",
      message: "Tout ce qui a été enregistré dans cette séance sera supprimé définitivement.\n\n"
        + "Le cours continue en direct pour tout le monde. Vous pourrez ensuite démarrer un nouvel enregistrement.",
      icon: 'bi-trash3', tone: 'danger', confirmText: "Oui, supprimer l'enregistrement", cancelText: 'Non, garder'
    });
    if (!ok) return;
    this.discarding = true;
    // Arrêt sans sauvegarde : plus aucun morceau n'est envoyé
    if (this.mediaRecorder) {
      this.mediaRecorder.ondataavailable = null;
      this.mediaRecorder.onstop = null;
      if (this.mediaRecorder.state !== 'inactive') this.mediaRecorder.stop();
    }
    this.displayStream?.getTracks().forEach(t => t.stop());
    this.micStream?.getTracks().forEach(t => t.stop());
    this.micStream = null;
    this.recordingAudioCtx?.close();
    this.recordingAudioCtx = null;
    this.broadcastMicGain = null;
    this.recording = false;
    this.chunkQueue = [];
    await this.waitForChunks(30000);   // le morceau en cours d'envoi finit avant la suppression
    try {
      await firstValueFrom(this.http.delete(`/api/teacher/virtual-classes/${this.vc.id}/recording`));
      this.recordedChunks = [];
      this.lastSavedAt = null;
      this.uploadSuccess = false;
      this.uploadError = '';
      this.vc.recordingUrl = null;
      this.dialogs.success('Enregistrement supprimé',
        "L'enregistrement a été supprimé. Le cours continue en direct : vous pouvez démarrer un nouvel enregistrement quand vous voulez.");
    } catch { /* la raison est affichée en popup par l'intercepteur d'erreurs */ }
    this.discarding = false;
  }

  /** Bouton « Arrêter l'enregistrement » : confirmation, puis message indiquant où trouver le cours. */
  async confirmStopRecording() {
    const ok = await this.dialogs.confirm({
      title: "Arrêter l'enregistrement ?",
      message: "Êtes-vous sûr de vouloir arrêter l'enregistrement ? Tout ce qui a été enregistré jusqu'ici sera sauvegardé. "
        + "Le cours continue en direct : seul l'enregistrement s'arrête.",
      icon: 'bi-stop-circle',
      tone: 'danger',
      confirmText: "Oui, arrêter l'enregistrement",
      cancelText: 'Non, continuer'
    });
    if (!ok || !this.recording) return;
    this.stopRecording(saved => this.announceSaved(saved));
  }

  /** Dit clairement au professeur ou à l'administrateur si le cours est enregistré, et où le retrouver. */
  private announceSaved(saved: boolean, intro = ''): Promise<void> {
    if (saved) {
      return this.dialogs.alert({
        title: 'Cours enregistré',
        message: intro + "L'enregistrement du cours est sauvegardé dans la plateforme. "
          + "Vous le retrouverez dans l'onglet « Passées » des Classes virtuelles, dès que la séance sera terminée.",
        icon: 'bi-check-circle',
        tone: 'success'
      });
    }
    return this.dialogs.alert({
      title: "Enregistrement non sauvegardé",
      message: intro + (this.uploadError || "L'enregistrement n'a pas pu être envoyé à la plateforme.")
        + " Ne fermez pas cette page et vérifiez votre connexion internet.",
      icon: 'bi-exclamation-triangle',
      tone: 'danger'
    });
  }

  stopRecording(onStopped?: (saved: boolean) => void) {
    this.stopCallback = onStopped || null;
    if (this.preview) this.preview.nativeElement.srcObject = null;
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      // stop() est asynchrone : onstop (qui termine la sauvegarde) arrive après le dernier morceau
      this.mediaRecorder.stop();
    } else {
      this.finishRecording();
    }
    this.displayStream?.getTracks().forEach(t => t.stop());
    this.micStream?.getTracks().forEach(t => t.stop());
    this.micStream = null;
    this.recordingAudioCtx?.close();
    this.recordingAudioCtx = null;
    this.broadcastMicGain = null;
    this.recording = false;
  }

  /** Envoie les morceaux en attente, un à la fois et dans l'ordre ; réessaie après une coupure réseau. */
  private sendChunks() {
    if (this.chunkSending || !this.vc) return;
    const next = this.chunkQueue[0];
    if (!next || this.chunkFailed) {
      this.chunkWaiters.splice(0).forEach(done => done());
      return;
    }
    this.chunkSending = true;
    const body = new FormData();
    body.append('file', next.blob, `session-${this.vc.id}-${next.seq}.webm`);
    this.http.post(`/api/teacher/virtual-classes/${this.vc.id}/recording/chunk`, body, {
      params: { seq: next.seq },
      context: new HttpContext().set(SILENT_ERRORS, true)
    }).subscribe({
      next: () => {
        this.chunkQueue.shift();
        this.chunkSending = false;
        this.chunkServerErrors = 0;
        this.lastSavedAt = new Date();
        this.sendChunks();
      },
      error: (e) => {
        this.chunkSending = false;
        // Erreur du serveur qui se répète (pas une coupure réseau) : inutile d'insister indéfiniment
        if (e?.status >= 500 && ++this.chunkServerErrors >= 10) e = { status: 409 };
        if (e?.status === 409 || e?.status === 403 || e?.status === 404) {
          // Le serveur a perdu le fil : la vidéo complète sera envoyée à la fin
          this.chunkFailed = true;
          this.chunkQueue = [];
          this.chunkWaiters.splice(0).forEach(done => done());
        } else {
          setTimeout(() => this.sendChunks(), 5000);
        }
      }
    });
  }

  /** Attend que tous les morceaux soient envoyés ; false si ce n'est pas fait à temps. */
  private waitForChunks(timeoutMs: number): Promise<boolean> {
    if (this.chunkQueue.length === 0 && !this.chunkSending) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.chunkWaiters.push(() => { clearTimeout(timer); resolve(this.chunkQueue.length === 0); });
    });
  }

  /** Vidéo de l'enregistrement pas encore arrivée sur la plateforme : gardée pour réessayer ou la télécharger. */
  unsentRecording: Blob | null = null;
  private unsentThumbnail = '';
  /** Morceaux encore à envoyer (affiché pendant l'envoi de la fin). */
  get chunksLeft(): number { return this.chunkQueue.length; }

  /**
   * Fin de l'enregistrement : derniers morceaux, miniature ; la vidéo complète en secours si besoin.
   * Sur une connexion faible, on attend (jusqu'à 15 min) que tous les morceaux soient partis : tout ce qui
   * est déjà envoyé est en sécurité sur le serveur. En cas d'échec, la vidéo reste dans la page : bouton
   * « Réessayer l'envoi » et copie à télécharger.
   */
  private async finishRecording() {
    if (!this.vc || this.recordedChunks.length === 0) {
      this.finishDone(false);
      return;
    }
    this.uploading = true;
    this.uploadError = '';
    const blob = new Blob(this.recordedChunks, { type: 'video/webm' });
    const thumbnail = await this.extractThumbnailFromBlob(blob);
    await this.sendFinalRecording(blob, thumbnail);
  }

  private finishDone(saved: boolean) {
    this.uploading = false;
    this.uploadSuccess = saved;
    const cb = this.stopCallback;
    this.stopCallback = null;
    cb?.(saved);
  }

  private async sendFinalRecording(blob: Blob, thumbnail: string) {
    if (!this.vc) return;
    const classId = this.vc.id;
    const silent = { context: new HttpContext().set(SILENT_ERRORS, true) };
    const allSent = !this.chunkFailed && await this.waitForChunks(15 * 60_000);
    try {
      if (allSent && !this.chunkFailed) {
        // Tout est déjà sur le serveur : la fin (miniature, version légère) peut échouer sans rien perdre
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await firstValueFrom(this.http.post(`/api/teacher/virtual-classes/${classId}/recording/finish`, { thumbnail }, silent));
            break;
          } catch {
            await new Promise(r => setTimeout(r, 3000 * (attempt + 1)));
          }
        }
      } else {
        // Secours : la vidéo complète, d'un seul envoi (jusqu'à 600 Mo)
        if (blob.size > 600 * 1024 * 1024) throw new Error('too-big');
        this.chunkQueue = [];
        const body = new FormData();
        body.append('file', blob, `session-${classId}.webm`);
        if (thumbnail) body.append('thumbnail', thumbnail);
        await firstValueFrom(this.http.post(`/api/teacher/virtual-classes/${classId}/recording`, body, silent));
      }
      this.unsentRecording = null;
      this.finishDone(true);
    } catch {
      this.unsentRecording = blob;
      this.unsentThumbnail = thumbnail;
      this.uploadError = this.chunkQueue.length && !this.chunkFailed
        ? `La fin de l'enregistrement n'est pas encore envoyée (${this.chunkQueue.length} morceau(x) d'1 s) : connexion trop faible. `
          + "Ce qui a déjà été envoyé est sauvegardé sur la plateforme. Ne fermez pas cette page, cliquez sur « Réessayer l'envoi »."
        : "L'enregistrement n'a pas pu être envoyé (connexion trop faible). Ne fermez pas cette page : "
          + "cliquez sur « Réessayer l'envoi », ou téléchargez une copie sur cet ordinateur.";
      this.finishDone(false);
    }
  }

  /** Réessaie d'envoyer l'enregistrement resté dans la page. */
  async retryUpload() {
    if (!this.unsentRecording || this.uploading) return;
    this.uploading = true;
    this.uploadError = '';
    this.sendChunks();
    await this.sendFinalRecording(this.unsentRecording, this.unsentThumbnail);
    if (this.uploadSuccess) this.dialogs.toast("Enregistrement envoyé : il sera dans l'onglet « Passées ».", 'success', 6000);
  }

  /** Copie de secours de l'enregistrement sur l'ordinateur du professeur. */
  downloadRecording() {
    if (!this.unsentRecording) return;
    const url = URL.createObjectURL(this.unsentRecording);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cours-${this.vc?.id ?? ''}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.webm`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  private extractThumbnailFromBlob(blob: Blob): Promise<string> {
    return new Promise(resolve => {
      const video = document.createElement('video');
      const url = URL.createObjectURL(blob);
      video.src = url;
      video.muted = true;
      video.currentTime = 1;
      video.onloadeddata = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 180;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, 320, 180);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
          resolve(dataUrl.split(',')[1]);
        } else {
          resolve('');
        }
        URL.revokeObjectURL(url);
      };
      video.onerror = () => { URL.revokeObjectURL(url); resolve(''); };
    });
  }

  /** Fin prévue de la séance ; chrono 2 minutes avant, puis arrêt et sauvegarde automatiques (côté animateur). */
  /** Durée modifiée pendant le cours (prolongé ou raccourci) : la fin automatique suit. */
  private refreshDuration() {
    if (!this.vc || this.ending || this.autoEnded) return;
    this.http.get<VirtualClass>(`/api/virtual-classes/${this.vc.id}`, { context: new HttpContext().set(SILENT_ERRORS, true) }).subscribe({
      next: fresh => {
        if (!this.vc || (fresh.durationMinutes === this.vc.durationMinutes && fresh.startedAt === this.vc.startedAt)) return;
        const longer = fresh.durationMinutes > this.vc.durationMinutes;
        this.vc.durationMinutes = fresh.durationMinutes;
        this.vc.startedAt = fresh.startedAt;
        if (this.endTicker) clearInterval(this.endTicker);
        this.startEndTimer();
        this.dialogs.toast(`Durée du cours : ${fresh.durationMinutes} min (fin à ${new Date(this.endAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}).`,
          longer ? 'success' : 'info', 6000);
      },
      error: () => {}
    });
  }

  private startEndTimer() {
    if (!this.vc || !this.isTeacher || !this.vc.durationMinutes) return;
    const durationMs = this.vc.durationMinutes * 60 * 1000;
    // Les 2 h du cours comptent à partir de son démarrage réel (enregistré par le serveur), même s'il a
    // commencé en retard ou en avance. Séance ancienne sans cette information : depuis l'entrée dans la salle.
    let started = this.vc.startedAt ? new Date(this.vc.startedAt).getTime() : NaN;
    if (!(started > 0)) {
      const key = `vc-room-entered-${this.vc.id}`;
      started = Date.now();
      try {
        const stored = Number(sessionStorage.getItem(key));
        if (stored > 0) started = stored; else sessionStorage.setItem(key, String(started));
      } catch { /* stockage indisponible : depuis maintenant */ }
    }
    this.endAt = started + durationMs;
    this.endTicker = setInterval(() => this.tickEnd(), 1000);
    this.tickEnd();
  }

  private tickEnd() {
    if (this.autoEnded || !this.vc) return;
    const left = this.endAt - Date.now();
    this.endCountdown = left <= VirtualClassRoomComponent.WARN_BEFORE_END_MS ? Math.ceil(Math.max(0, left) / 1000) : null;
    if (left > 0 || this.ending) return;
    this.autoEnded = true;
    this.endCountdown = null;
    if (this.endTicker) clearInterval(this.endTicker);
    this.endSession(true);
  }

  /** « Terminer la session » : confirmation, sauvegarde de l'enregistrement, puis l'onglet « Passées ». */
  /**
   * Flèche « retour » : un administrateur qui quitte une séance en cours choisit entre la terminer,
   * la remettre « À venir », ou juste quitter. Les autres quittent directement.
   */
  async leave(event: Event) {
    event.preventDefault();
    if (!this.vc || !this.authService.isAdmin || this.vc.status !== 'ONGOING') {
      this.router.navigate(['/virtual-class']);
      return;
    }
    const choice = await this.dialogs.open<LeaveChoice>(LeaveChoiceComponent, {
      title: 'Quitter la séance', icon: 'bi-box-arrow-left', size: 'md',
      data: { title: this.vc.title, broadcasting: this.recording }
    }).afterClosed;
    if (choice === 'end') {
      await this.endSession(false, true);
    } else if (choice === 'schedule') {
      try {
        await firstValueFrom(this.http.put(`/api/teacher/virtual-classes/${this.vc.id}/status`, {}, { params: { status: 'SCHEDULED' } }));
        this.vc.status = 'SCHEDULED';
        this.dialogs.toast('Séance remise dans « À venir ».', 'success');
        this.router.navigate(['/virtual-class'], { queryParams: { tab: 'upcoming' } });
      } catch (e: any) {
        this.dialogs.toast(e?.error?.message || 'Impossible de remettre la séance « À venir ».', 'danger');
      }
    } else if (choice === 'leave') {
      this.router.navigate(['/virtual-class'], { queryParams: { tab: 'ongoing' } });
    }
  }

  /** @param confirmed déjà confirmé (fenêtre « Quitter la séance ») : pas de seconde question */
  async endSession(auto = false, confirmed = false) {
    if (!this.vc || this.ending) return;
    const ok = auto || confirmed || await this.dialogs.confirm({
      title: 'Terminer la séance ?',
      message: this.recording
        ? "L'enregistrement en cours sera arrêté et sauvegardé, puis la séance sera fermée : "
          + "le lien ne permettra plus d'entrer. Le cours enregistré sera dans l'onglet « Passées »."
        : "La séance sera fermée pour tout le monde : le lien ne permettra plus d'entrer.",
      icon: 'bi-box-arrow-right',
      tone: 'warning',
      confirmText: 'Oui, terminer la séance',
      cancelText: 'Non, continuer le cours'
    });
    if (!ok) return;
    this.ending = true;

    let saved = this.uploadSuccess;
    if (this.recording) {
      // On attend que l'enregistrement soit arrêté ET sauvegardé avant de quitter la page
      saved = await new Promise<boolean>(resolve => this.stopRecording(resolve));
      if (!saved) {
        this.ending = false;
        await this.announceSaved(false);
        return;
      }
    }

    if (this.isTeacher && this.vc.status !== 'COMPLETED') {
      try {
        await firstValueFrom(this.http.put(`/api/teacher/virtual-classes/${this.vc.id}/status`, {}, { params: { status: 'COMPLETED' } }));
      } catch { /* la page des classes affichera l'état réel */ }
    }
    this.ending = false;
    try { sessionStorage.removeItem(`vc-room-entered-${this.vc.id}`); } catch { /* sans effet */ }
    const reason = auto ? `La durée prévue (${this.vc.durationMinutes} min) est atteinte. ` : '';
    await this.dialogs.alert(saved
      ? {
          title: auto ? 'Durée atteinte — cours enregistré' : 'Séance terminée — cours enregistré',
          message: reason + "La séance est terminée et son enregistrement est sauvegardé. "
            + "Vous allez le trouver dans l'onglet « Passées » des Classes virtuelles.",
          icon: 'bi-check-circle',
          tone: 'success',
          confirmText: "Voir l'onglet Passées"
        }
      : {
          title: auto ? 'Durée atteinte — séance terminée' : 'Séance terminée',
          message: reason + "La séance est terminée. Elle n'a pas été enregistrée ; vous la retrouverez dans l'onglet « Passées ».",
          icon: 'bi-info-circle',
          tone: 'info',
          confirmText: "Voir l'onglet Passées"
        });
    this.router.navigate(['/virtual-class'], { queryParams: { tab: 'past' } });
  }
}
