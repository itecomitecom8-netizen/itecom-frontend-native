import { AfterViewChecked, Component, ElementRef, Input, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { SILENT_ERRORS } from '../../core/interceptors/error.interceptor';

interface Participant { name: string; role: 'TEACHER' | 'ADMIN' | 'STUDENT' | 'GUEST'; }
interface ChatMessage { id: number; at: number; name: string; role: string; text: string; }

/**
 * Panneau de la salle, à côté de la vidéo (comme sur Zoom) : personnes présentes et chat.
 * Tout passe par le serveur ITECOM ; lecture toutes les 3 s pour le chat, 10 s pour les présents.
 */
@Component({
  selector: 'app-class-side-panel',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <div class="side card border-0 shadow-sm">
      <div class="side-tabs">
        <button type="button" [class.active]="tab === 'chat'" (click)="open('chat')">
          <i class="bi bi-chat-dots me-1"></i>Chat
          <span *ngIf="unread" class="badge bg-danger ms-1">{{ unread }}</span>
        </button>
        <button type="button" [class.active]="tab === 'people'" (click)="open('people')">
          <i class="bi bi-people me-1"></i>Participants <span class="badge bg-primary ms-1">{{ participants.length }}</span>
        </button>
      </div>

      <!-- Participants -->
      <div *ngIf="tab === 'people'" class="side-body">
        <div *ngIf="!participants.length" class="text-muted small p-3">Personne n'est encore connecté.</div>
        <div *ngFor="let p of participants" class="person">
          <span class="avatar" [ngClass]="'r-' + p.role">{{ initials(p.name) }}</span>
          <span class="flex-grow-1 text-truncate">{{ p.name }}</span>
          <span class="role-badge" [ngClass]="'r-' + p.role">{{ roleLabel(p.role) }}</span>
        </div>
      </div>

      <!-- Chat -->
      <ng-container *ngIf="tab === 'chat'">
        <div #messagesBox class="side-body chat-body">
          <div *ngIf="!messages.length" class="text-muted small p-3 text-center">
            Aucun message pour l'instant. Posez vos questions ici : le professeur les voit pendant le cours.
          </div>
          <div *ngFor="let m of messages" class="msg" [class.mine]="m.name === myName">
            <div class="msg-head">
              <strong>{{ m.name }}</strong>
              <span *ngIf="m.role !== 'STUDENT'" class="role-badge" [ngClass]="'r-' + m.role">{{ roleLabel(m.role) }}</span>
              <span class="text-muted ms-auto">{{ m.at | date:'HH:mm' }}</span>
            </div>
            <div class="msg-text">{{ m.text }}</div>
          </div>
        </div>
        <form class="chat-form" (ngSubmit)="send()">
          <input class="form-control form-control-sm" name="draft" [(ngModel)]="draft" maxlength="1000"
                 placeholder="Écrire un message…" autocomplete="off" [disabled]="sending">
          <button class="btn btn-sm btn-primary" type="submit" [disabled]="sending || !draft.trim()" aria-label="Envoyer">
            <i class="bi bi-send-fill"></i>
          </button>
        </form>
        <div *ngIf="error" class="text-danger small px-2 pb-2">{{ error }}</div>
      </ng-container>
    </div>
  `,
  styles: [`
    .side { display: flex; flex-direction: column; height: 100%; min-height: 420px; max-height: 80vh; overflow: hidden; }
    .side-tabs { display: flex; border-bottom: 1px solid #e5e7eb; }
    .side-tabs button { flex: 1; border: 0; background: transparent; padding: 10px 6px; font-weight: 600; font-size: .9rem; color: #64748b; border-bottom: 3px solid transparent; }
    .side-tabs button.active { color: #1d4ed8; border-bottom-color: #1d4ed8; }
    .side-body { flex: 1; overflow-y: auto; }
    .person { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: .9rem; }
    .avatar { width: 32px; height: 32px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
      color: #fff; font-size: .75rem; font-weight: 700; flex-shrink: 0; background: #64748b; }
    .avatar.r-TEACHER { background: #b91c1c; } .avatar.r-ADMIN { background: #7c3aed; } .avatar.r-STUDENT { background: #2563eb; } .avatar.r-GUEST { background: #0f766e; }
    .role-badge { font-size: .68rem; padding: 2px 6px; border-radius: 6px; background: #f1f5f9; color: #475569; white-space: nowrap; }
    .role-badge.r-TEACHER { background: #fee2e2; color: #991b1b; } .role-badge.r-ADMIN { background: #ede9fe; color: #5b21b6; }
    .role-badge.r-GUEST { background: #ccfbf1; color: #115e59; }
    .chat-body { padding: 8px; background: #f8fafc; }
    .msg { background: #fff; border-radius: 10px; padding: 6px 10px; margin-bottom: 6px; box-shadow: 0 1px 2px rgba(0,0,0,.05); }
    .msg.mine { background: #dbeafe; }
    .msg-head { display: flex; align-items: center; gap: 6px; font-size: .75rem; margin-bottom: 2px; }
    .msg-text { font-size: .9rem; white-space: pre-wrap; word-break: break-word; }
    .chat-form { display: flex; gap: 6px; padding: 8px; border-top: 1px solid #e5e7eb; }
  `]
})
export class ClassSidePanelComponent implements OnInit, OnDestroy, AfterViewChecked {
  /** Racine des points d'accès : /api/virtual-classes/{id} ou /api/public/virtual-classes/invite/{token}. */
  @Input({ required: true }) apiBase!: string;
  /** Invité : identifiant de son navigateur (signe ses messages). */
  @Input() session: string | null = null;
  /** Nom de la personne connectée : ses messages sont mis en évidence. */
  @Input() myName = '';
  @ViewChild('messagesBox') messagesBox?: ElementRef<HTMLDivElement>;

  tab: 'chat' | 'people' = 'chat';
  participants: Participant[] = [];
  messages: ChatMessage[] = [];
  unread = 0;
  draft = '';
  sending = false;
  error = '';

  private lastId = 0;
  private scrollPending = false;
  private chatTimer: ReturnType<typeof setInterval> | null = null;
  private peopleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly silent = { context: new HttpContext().set(SILENT_ERRORS, true) };

  constructor(private http: HttpClient) {}

  ngOnInit() {
    this.loadPeople();
    this.loadChat();
    this.peopleTimer = setInterval(() => this.loadPeople(), 10_000);
    this.chatTimer = setInterval(() => this.loadChat(), 3_000);
  }

  ngOnDestroy() {
    if (this.chatTimer) clearInterval(this.chatTimer);
    if (this.peopleTimer) clearInterval(this.peopleTimer);
  }

  ngAfterViewChecked() {
    if (this.scrollPending && this.messagesBox) {
      const el = this.messagesBox.nativeElement;
      el.scrollTop = el.scrollHeight;
      this.scrollPending = false;
    }
  }

  open(tab: 'chat' | 'people') {
    this.tab = tab;
    if (tab === 'chat') { this.unread = 0; this.scrollPending = true; }
  }

  roleLabel(role: string): string {
    return ({ TEACHER: 'Professeur', ADMIN: 'Administration', STUDENT: 'Étudiant', GUEST: 'Invité' } as Record<string, string>)[role] || role;
  }

  initials(name: string): string {
    return (name || '?').replace(/\(.*?\)/g, '').trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() || '').join('') || '?';
  }

  private get params(): HttpParams {
    return this.session ? new HttpParams().set('session', this.session) : new HttpParams();
  }

  private loadPeople() {
    this.http.get<Participant[]>(`${this.apiBase}/participants`, { ...this.silent, params: this.params }).subscribe({
      next: list => this.participants = list || [],
      error: () => {}
    });
  }

  private loadChat() {
    this.http.get<ChatMessage[]>(`${this.apiBase}/chat`, { ...this.silent, params: this.params.set('after', this.lastId) }).subscribe({
      next: list => this.add(list || []),
      error: () => {}
    });
  }

  private add(list: ChatMessage[]) {
    const fresh = list.filter(m => m.id > this.lastId);
    if (!fresh.length) return;
    this.messages = [...this.messages, ...fresh].slice(-300);
    this.lastId = fresh[fresh.length - 1].id;
    if (this.tab === 'chat') this.scrollPending = true;
    else this.unread += fresh.filter(m => m.name !== this.myName).length;
  }

  send() {
    const text = this.draft.trim();
    if (!text || this.sending) return;
    this.sending = true;
    this.error = '';
    this.http.post<ChatMessage>(`${this.apiBase}/chat`, { text }, { ...this.silent, params: this.params }).subscribe({
      next: () => {
        this.sending = false;
        this.draft = '';
        // Relecture tout de suite : les messages des autres arrivés entre-temps ne sont pas sautés
        this.loadChat();
        this.scrollPending = true;
      },
      error: e => {
        this.sending = false;
        this.error = e?.error?.message || 'Message non envoyé : vérifiez votre connexion.';
      }
    });
  }
}
