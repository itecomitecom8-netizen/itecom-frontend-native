import { Component, OnInit } from '@angular/core';
import { PaginatePipe, PaginationComponent, Pager } from '../../shared/components/pagination.component';
import { CommonModule } from '@angular/common';
import { pickVideoUrl } from '../../core/utils/video-quality';

/** Le navigateur lit-il le WebM (Chrome, Edge, Firefox) ? Safari et iPhone, non. */
function canPlayWebm(): boolean {
  try { return !!document.createElement('video').canPlayType('video/webm; codecs="vp9,opus"'); } catch { return false; }
}
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpEventType } from '@angular/common/http';
import { Observable, firstValueFrom } from 'rxjs';
import { DialogService } from '../../core/services/dialog.service';
import { AuthService } from '../../core/services/auth.service';
import { StudentPickerComponent, PickedStudent, studentsCsv, toPickedStudent } from '../../shared/components/student-picker.component';

interface VirtualClass {
  id: number;
  title: string;
  description: string;
  scheduledAt: string;
  durationMinutes: number;
  roomName: string;
  recordingUrl: string | null;
  recordingLightUrl?: string | null;
  recordingHlsUrl?: string | null;
  status: string;
  teacherName: string | null;
  teacherId: number | null;
  courseTitle: string | null;
  thumbnailData: string | null;
  hasRecording: boolean;
  recordingLost?: boolean;
  guestCount?: number;
  sharedLinkActive?: boolean;
}

interface GuestInvite { id: number; name: string; email: string; link: string; active: boolean; emailSentAt: string | null; }
interface InvitesState { sharedLink: string | null; sharedLinkActive: boolean; guests: GuestInvite[]; }
interface InviteFailure { email: string; name: string; reason: string; }

@Component({
  selector: 'app-virtual-class',
  standalone: true,
  imports: [PaginationComponent, PaginatePipe, CommonModule, RouterLink, FormsModule, StudentPickerComponent],
  template: `
    <div class="fade-in-up">
      <div class="d-flex justify-content-between align-items-center mb-4">
        <div>
          <h1 class="fw-bold mb-1"><i class="bi bi-camera-video me-1"></i>Classes Virtuelles</h1>
          <p class="text-muted">Rejoignez des sessions en direct avec vos professeurs</p>
        </div>
        <div *ngIf="authService.isAdmin">
          <button class="btn btn-primary-custom" (click)="openCreate()">
            <i class="bi bi-plus-circle me-2"></i>Créer une session
          </button>
        </div>
      </div>

      <!-- Filtre par professeur (admin) -->
      <div *ngIf="authService.isAdmin && teacherOptions.length > 1" class="d-flex align-items-center gap-2 mb-3" style="max-width:420px">
        <label for="vc-teacher-filter" class="small fw-semibold text-nowrap mb-0"><i class="bi bi-person-video3 me-1"></i>Professeur</label>
        <select id="vc-teacher-filter" class="form-select form-select-sm" [(ngModel)]="teacherFilter" (ngModelChange)="classesPg.reset()">
          <option [ngValue]="null">Tous les professeurs</option>
          <option *ngFor="let t of teacherOptions" [ngValue]="t.id">{{ t.name }}</option>
        </select>
      </div>

      <!-- Tabs -->
      <ul class="nav nav-pills mb-4">
        <li class="nav-item">
          <button class="nav-link" [class.active]="activeTab === 'upcoming'" (click)="activeTab = 'upcoming'; classesPg.reset()">
            <i class="bi bi-calendar3 me-1"></i>À venir
          </button>
        </li>
        <li class="nav-item">
          <button class="nav-link" [class.active]="activeTab === 'ongoing'" (click)="activeTab = 'ongoing'; classesPg.reset()">
            <i class="bi bi-record-circle me-1"></i>En cours
          </button>
        </li>
        <li class="nav-item">
          <button class="nav-link" [class.active]="activeTab === 'past'" (click)="activeTab = 'past'; classesPg.reset()">
            <i class="bi bi-folder me-1"></i>Passées
          </button>
        </li>
      </ul>

      <!-- Loading -->
      <div *ngIf="loading" class="text-center py-5">
        <div class="spinner-border text-primary"></div>
      </div>

      <!-- Classe list -->
      <div class="row g-4" *ngIf="!loading">
        <div *ngIf="filteredClasses.length === 0" class="col-12 text-center py-5">
          <div style="font-size:4rem"><i class="bi bi-inbox"></i></div>
          <h4 class="mt-3">Aucune classe {{ getTabLabel() }}</h4>
        </div>

        <div class="col-md-6 col-xl-4" *ngFor="let vc of filteredClasses | paginate: classesPg.page : classesPg.size" [id]="'vc-' + vc.id">
          <div class="card border-0 shadow-sm h-100" style="border-radius:16px; overflow:hidden; transition: box-shadow .3s"
               [style.box-shadow]="highlightId === vc.id ? '0 0 0 3px #2b3ea8' : null">
            <!-- Status banner -->
            <div class="p-3 text-white text-center fw-semibold"
                 [style.background]="isOverdue(vc) ? '#94a3b8' : getStatusColor(vc.status)">
              <i class="me-2" [class.bi-clock]="vc.status === 'SCHEDULED' && !isOverdue(vc)"
                 [class.bi-exclamation-circle]="isOverdue(vc)"
                 [class.bi-record-circle]="vc.status === 'ONGOING'"
                 [class.bi-check-circle]="vc.status === 'COMPLETED'"></i>
              {{ isOverdue(vc) ? 'Non tenue' : getStatusLabel(vc.status) }}
            </div>

            <!-- Zone vidéo : toujours visible pour les sessions avec enregistrement -->
            <div *ngIf="vc.hasRecording" style="position:relative; background:#111; height:180px; overflow:hidden; cursor:pointer"
                 (click)="toggleInlinePlay(vc)">

              <!-- Miniature (si disponible) ou placeholder -->
              <ng-container *ngIf="playingVcId !== vc.id">
                <img *ngIf="vc.thumbnailData"
                     [src]="'data:image/jpeg;base64,' + vc.thumbnailData"
                     alt="miniature"
                     style="width:100%; height:100%; object-fit:cover; opacity:0.9; transition:opacity .2s">
                <div *ngIf="!vc.thumbnailData"
                     style="width:100%; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; color:#555">
                  <i class="bi bi-camera-video" style="font-size:2.2rem"></i>
                  <span style="font-size:.75rem">Enregistrement disponible</span>
                </div>
              </ng-container>

              <!-- Lecteur vidéo inline -->
              <video *ngIf="playingVcId === vc.id && playingObjectUrl"
                     [src]="playingObjectUrl"
                     preload="metadata" playsinline
                     (click)="$event.stopPropagation()"
                     (canplay)="onVideoReady($event)"
                     (error)="onVideoError()"
                     (pause)="videoIsPaused = true"
                     (play)="videoIsPaused = false"
                     (ended)="videoIsPaused = true"
                     style="width:100%; height:100%; object-fit:contain; background:#000">
              </video>

              <!-- Spinner de chargement -->
              <div *ngIf="loadingVcId === vc.id"
                   style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,.65)">
                <div class="spinner-border text-light"></div>
              </div>

              <!-- Bouton Play / Pause YouTube-style -->
              <div *ngIf="loadingVcId !== vc.id"
                   style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center">
                <div style="background:rgba(0,0,0,.55); border-radius:50%; width:54px; height:54px;
                            display:flex; align-items:center; justify-content:center;
                            transition:background .15s; box-shadow:0 2px 8px rgba(0,0,0,.4)">
                  <i [class]="(playingVcId === vc.id && !videoIsPaused) ? 'bi bi-pause-fill' : 'bi bi-play-fill'"
                     style="color:#fff; font-size:1.5rem; margin-left:2px"></i>
                </div>
              </div>

              <!-- Plein écran -->
              <button *ngIf="playingVcId === vc.id && playingObjectUrl && loadingVcId !== vc.id"
                      type="button" title="Plein écran" aria-label="Afficher la vidéo en plein écran"
                      (click)="openFullscreen($event)"
                      style="position:absolute; right:8px; bottom:8px; z-index:2; border:0; border-radius:8px;
                             width:36px; height:36px; background:rgba(0,0,0,.6); color:#fff;
                             display:flex; align-items:center; justify-content:center">
                <i class="bi bi-arrows-fullscreen"></i>
              </button>
            </div>

            <div class="card-body p-4">
              <div class="d-flex justify-content-between align-items-start mb-2">
                <h5 class="fw-bold mb-0">{{ vc.title }}</h5>
                <button *ngIf="canDelete(vc)"
                        class="btn btn-sm btn-outline-danger ms-2"
                        title="Supprimer l'enregistrement"
                        (click)="$event.stopPropagation(); confirmDeleteRecording(vc)">
                  <i class="bi bi-trash"></i>
                </button>
              </div>
              <p class="text-muted small mb-3">{{ vc.description }}</p>

              <!-- Téléchargement de la vidéo du cours, pour la revoir sans connexion -->
              <div *ngIf="vc.hasRecording && vc.status === 'COMPLETED'" class="d-flex flex-wrap gap-2 mb-3">
                <a class="btn btn-sm btn-outline-primary" [href]="downloadUrl(vc)" [attr.download]="downloadName(vc, false)"
                   (click)="$event.stopPropagation()">
                  <i class="bi bi-download me-1"></i>Télécharger la vidéo
                </a>
              </div>

              <div class="d-flex flex-column gap-2 small text-muted mb-4">
                <div><i class="bi bi-calendar3 me-2 text-primary"></i>{{ vc.scheduledAt | date:'EEEE d MMMM y':'':'fr' }}</div>
                <div><i class="bi bi-clock me-2 text-primary"></i>{{ vc.scheduledAt | date:'HH:mm' }} · {{ vc.durationMinutes }}min</div>
                <div *ngIf="vc.teacherName"><i class="bi bi-person me-2 text-primary"></i>{{ vc.teacherName }}</div>
                <div *ngIf="vc.courseTitle"><i class="bi bi-book me-2 text-primary"></i>{{ vc.courseTitle }}</div>
              </div>

              <button *ngIf="vc.status === 'ONGOING'"
                      class="btn btn-danger fw-bold w-100"
                      (click)="joinRoom(vc.id)">
                <i class="bi bi-camera-video-fill me-2"></i>Rejoindre maintenant
              </button>
              <!-- Séance démarrée par erreur ou trop tôt : elle repasse dans « À venir » -->
              <button *ngIf="vc.status === 'ONGOING' && canSeeAttendance(vc)"
                      class="btn btn-outline-secondary w-100 mt-2" (click)="backToScheduled(vc)">
                <i class="bi bi-calendar3 me-2"></i>Remettre en « À venir »
              </button>
              <button *ngIf="vc.status === 'SCHEDULED' && !isOverdue(vc) && (authService.isTeacher || authService.isAdmin)"
                      class="btn btn-primary fw-bold w-100"
                      (click)="startSession(vc)">
                <i class="bi bi-play-circle me-2"></i>Démarrer la session
                <small *ngIf="isBeforeStart(vc)" class="d-block fw-normal opacity-75">prévue le {{ vc.scheduledAt | date:'dd/MM à HH:mm' }}</small>
              </button>
              <button *ngIf="vc.status === 'SCHEDULED' && !isOverdue(vc) && authService.isStudent" class="btn btn-outline-primary w-100" disabled>
                <i class="bi bi-bell me-2"></i>Rappel activé
              </button>
              <div *ngIf="vc.status === 'SCHEDULED' && isOverdue(vc)" class="d-grid">
                <button *ngIf="authService.isTeacher || authService.isAdmin" class="btn btn-outline-primary w-100" (click)="startSession(vc)">
                  <i class="bi bi-play-circle me-2"></i>Démarrer en retard
                </button>
                <button *ngIf="authService.isStudent" class="btn btn-outline-secondary w-100" disabled>
                  <i class="bi bi-archive me-2"></i>Session non tenue
                </button>
              </div>
              <!-- Vidéo du cours importée à la main (copie de secours après un envoi raté) -->
              <div *ngIf="canImportRecording(vc)" class="mb-2">
                <div *ngIf="importingId === vc.id" class="small">
                  <div class="d-flex justify-content-between mb-1"><span>Envoi de la vidéo… ne fermez pas la page</span><span>{{ importProgress }} %</span></div>
                  <div class="progress" style="height:8px"><div class="progress-bar progress-bar-striped progress-bar-animated" [style.width.%]="importProgress"></div></div>
                </div>
                <label *ngIf="importingId !== vc.id" class="btn btn-sm btn-outline-primary w-100 mb-0" [class.disabled]="importingId !== null">
                  <i class="bi bi-upload me-2"></i>Importer la vidéo du cours
                  <input type="file" accept="video/*,.webm,.mkv" hidden [disabled]="importingId !== null"
                         (change)="$event.stopPropagation(); importRecording(vc, $event)">
                </label>
              </div>
              <div *ngIf="vc.status === 'COMPLETED' && !vc.hasRecording && vc.recordingLost"
                   class="alert alert-warning small py-2 mb-0" role="status">
                <i class="bi bi-exclamation-triangle me-1"></i>
                Enregistrement perdu lors d'une mise à jour du serveur : la vidéo n'est plus disponible.
              </div>
              <div *ngIf="vc.status === 'COMPLETED' && !vc.hasRecording && !vc.recordingLost" class="d-grid">
                <button class="btn btn-outline-secondary w-100" disabled>
                  <i class="bi bi-archive me-2"></i>Session terminée (sans enregistrement)
                </button>
              </div>
              <!-- Séance terminée trop tôt, sans enregistrement : on la rouvre, le lien déjà partagé redevient utilisable -->
              <button *ngIf="vc.status === 'COMPLETED' && !vc.hasRecording && canSeeAttendance(vc)"
                      class="btn btn-outline-primary w-100 mt-2" (click)="reopenSession(vc)">
                <i class="bi bi-arrow-counterclockwise me-2"></i>Rouvrir la séance (même lien)
              </button>
              <!-- Séance à venir : titre et durée modifiables -->
              <button *ngIf="canSeeAttendance(vc) && vc.status === 'SCHEDULED'"
                      class="btn btn-outline-primary w-100 mt-2" (click)="openEdit(vc)">
                <i class="bi bi-pencil-square me-2"></i>Modifier le titre et la durée
              </button>
              <button *ngIf="canSeeAttendance(vc) && vc.status !== 'CANCELLED' && !(vc.status === 'COMPLETED' && vc.hasRecording)"
                      class="btn btn-outline-secondary w-100 mt-2" (click)="openInvites(vc)">
                <i class="bi bi-link-45deg me-2"></i>Lien de la séance
                <span *ngIf="vc.guestCount" class="badge bg-secondary ms-1">{{ vc.guestCount }}</span>
                <span *ngIf="vc.sharedLinkActive" class="badge bg-success ms-1" title="Lien partagé actif"><i class="bi bi-link"></i></span>
              </button>
              <a *ngIf="authService.isAdmin && (vc.status !== 'SCHEDULED' || isOverdue(vc))"
                 [routerLink]="['/virtual-class', vc.id, 'attendance']"
                 class="btn btn-outline-primary w-100 mt-2">
                <i class="bi bi-person-check me-2"></i>Présences et rapport
              </a>
              <!-- Admin : supprimer la séance, quel que soit l'onglet (à venir, en cours, passée) -->
              <button *ngIf="authService.isAdmin" type="button" class="btn btn-outline-danger w-100 mt-2"
                      [disabled]="deletingClassId === vc.id" (click)="deleteSession(vc)">
                <span *ngIf="deletingClassId === vc.id" class="spinner-border spinner-border-sm me-2"></span>
                <i *ngIf="deletingClassId !== vc.id" class="bi bi-trash3 me-2"></i>Supprimer la séance
              </button>
            </div>
          </div>
        </div>
      </div>
      <app-pagination [pager]="classesPg" [total]="filteredClasses.length"></app-pagination>

      <!-- How it works (if empty) -->
      <div *ngIf="!loading && classes.length === 0" class="mt-4">
        <div class="card border-0 bg-light p-5 rounded-4 text-center">
          <h4 class="fw-bold mb-4">Comment fonctionnent les classes virtuelles ?</h4>
          <div class="row g-4">
            <div class="col-md-3" *ngFor="let step of howItWorks">
              <div style="font-size:2.5rem"><i class="bi" [ngClass]="step.icon"></i></div>
              <h6 class="fw-bold mt-2">{{ step.title }}</h6>
              <p class="text-muted small">{{ step.desc }}</p>
            </div>
          </div>
        </div>
      </div>

      <!-- Create Modal -->
      <div class="modal fade show d-block" *ngIf="showCreateModal" style="background:rgba(0,0,0,.5);overflow-y:auto">
        <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
          <div class="modal-content border-0 rounded-4">
            <div class="modal-header border-0 p-4">
              <h5 class="modal-title fw-bold"><i class="bi bi-calendar-event me-1"></i>Créer une classe virtuelle</h5>
              <button class="btn-close" (click)="showCreateModal = false"></button>
            </div>
            <div class="modal-body p-4">
              <div class="mb-3">
                <label class="form-label fw-semibold">Titre</label>
                <input type="text" class="form-control" [(ngModel)]="newClass.title" placeholder="Ex: Introduction à Java">
              </div>
              <div class="mb-3">
                <label class="form-label fw-semibold">Description</label>
                <textarea class="form-control" rows="3" [(ngModel)]="newClass.description"></textarea>
              </div>
              <div class="row g-3 mb-3">
                <div class="col-7">
                  <label class="form-label fw-semibold">Date et heure</label>
                  <input type="datetime-local" class="form-control" [(ngModel)]="newClass.scheduledAt">
                </div>
                <div class="col-5">
                  <label class="form-label fw-semibold">Durée (min)</label>
                  <input type="number" class="form-control" [(ngModel)]="newClass.durationMinutes" value="60">
                </div>
              </div>
              <div class="mb-3">
                <label class="form-label fw-semibold" for="vc-teacher">Professeur *</label>
                <select id="vc-teacher" class="form-select" [(ngModel)]="newTeacherId">
                  <option [ngValue]="null" disabled>Choisir le professeur qui anime la séance</option>
                  <option *ngFor="let t of teachers" [ngValue]="t.id">{{ t.firstName }} {{ t.lastName }} · {{ t.email }}</option>
                </select>
                <div *ngIf="teachersLoaded && !teachers.length" class="form-text text-danger">
                  Aucun compte professeur : créez-le d'abord depuis la gestion des utilisateurs.
                </div>
              </div>
              <div class="alert alert-light border small mb-3">
                <i class="bi bi-link-45deg me-1"></i>
                <strong>Un lien unique est créé pour la séance.</strong> Envoyez-le au professeur et aux étudiants
                (WhatsApp, email…) : le professeur, connecté à son compte, y entre en animateur ;
                les étudiants y entrent en tapant leur nom, sans compte.
              </div>
              <div class="mb-3">
                <label class="form-label fw-semibold">Étudiants avec compte <span class="fw-normal text-muted">(facultatif)</span></label>
                <app-student-picker [students]="newStudents" [targetLevels]="newLevels" [allowGuests]="true"></app-student-picker>
                <div class="form-text">La séance s'affiche aussi dans leur espace « Classes virtuelles ».</div>
              </div>

              <!-- Classes simultanées : même date, même durée, un autre cours et un autre professeur -->
              <div *ngFor="let p of parallelClasses; let i = index" class="border rounded-3 p-3 mb-3 bg-light">
                <div class="d-flex align-items-center mb-2">
                  <strong class="flex-grow-1"><i class="bi bi-collection-play me-1"></i>Classe simultanée n° {{ i + 2 }}</strong>
                  <button type="button" class="btn btn-sm btn-outline-danger" (click)="removeParallel(i)">
                    <i class="bi bi-x-lg me-1"></i>Retirer
                  </button>
                </div>
                <div class="form-text mb-2">Même date et même durée que la première classe ; son propre lien sera créé.</div>
                <div class="mb-2">
                  <label class="form-label fw-semibold small">Titre du cours *</label>
                  <input type="text" class="form-control" [(ngModel)]="p.title" placeholder="Ex : Droit public">
                </div>
                <div class="mb-2">
                  <label class="form-label fw-semibold small">Professeur *</label>
                  <select class="form-select" [(ngModel)]="p.teacherId">
                    <option [ngValue]="null" disabled>Choisir le professeur de ce cours</option>
                    <option *ngFor="let t of teachers" [ngValue]="t.id">{{ t.firstName }} {{ t.lastName }} · {{ t.email }}</option>
                  </select>
                </div>
                <label class="form-label fw-semibold small">Étudiants de ce cours <span class="fw-normal text-muted">(facultatif)</span></label>
                <app-student-picker [students]="p.students" [targetLevels]="p.levels" [allowGuests]="true"></app-student-picker>
              </div>
              <button type="button" class="btn btn-outline-primary w-100 mb-3" (click)="addParallel()">
                <i class="bi bi-plus-circle me-1"></i>Ajouter une classe simultanée (autre cours, autre professeur, même horaire)
              </button>

              <div *ngIf="createError" class="alert alert-danger py-2 mb-3 small">{{ createError }}</div>
              <div class="alert alert-info small mb-0">
                <i class="bi bi-info-circle me-1"></i>
                Un salon de visioconférence intégré sera généré automatiquement pour cette session,
                aucun lien externe n'est nécessaire.
              </div>
            </div>
            <div class="modal-footer border-0 p-4 pt-0">
              <button class="btn btn-outline-secondary" (click)="showCreateModal = false">Annuler</button>
              <button class="btn btn-primary-custom" (click)="createClass()" [disabled]="creating">
                <span *ngIf="creating" class="spinner-border spinner-border-sm me-2"></span>
                <i *ngIf="!creating" class="bi bi-check-circle me-2"></i>
                {{ parallelClasses.length ? 'Créer les ' + (parallelClasses.length + 1) + ' classes' : 'Créer la session' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Modifier une séance à venir -->
      <div class="modal fade show d-block" *ngIf="editing" style="background:rgba(0,0,0,.5);overflow-y:auto" role="dialog" aria-modal="true">
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content border-0 rounded-4">
            <div class="modal-header border-0 p-4 pb-2">
              <h5 class="modal-title fw-bold"><i class="bi bi-pencil-square me-1"></i>Modifier la séance à venir</h5>
              <button class="btn-close" (click)="editing = null" [disabled]="editSaving"></button>
            </div>
            <div class="modal-body p-4 pt-2">
              <div class="mb-3">
                <label class="form-label fw-semibold" for="vc-edit-title">Titre du cours</label>
                <input id="vc-edit-title" type="text" class="form-control" [(ngModel)]="editTitle" maxlength="255">
              </div>
              <div class="mb-2">
                <label class="form-label fw-semibold" for="vc-edit-duration">Durée (minutes)</label>
                <input id="vc-edit-duration" type="number" class="form-control" [(ngModel)]="editDuration" min="5" max="600">
                <div class="form-text">
                  La séance se terminera automatiquement à la fin de cette durée
                  <span *ngIf="editDuration > 0">(fin prévue à {{ editEndLabel }})</span>.
                </div>
              </div>
              <div *ngIf="editError" class="alert alert-danger py-2 small mb-0">{{ editError }}</div>
            </div>
            <div class="modal-footer border-0 p-4 pt-0">
              <button class="btn btn-outline-secondary" (click)="editing = null" [disabled]="editSaving">Annuler</button>
              <button class="btn btn-primary-custom" (click)="saveEdit()" [disabled]="editSaving">
                <span *ngIf="editSaving" class="spinner-border spinner-border-sm me-2"></span>
                <i *ngIf="!editSaving" class="bi bi-check-circle me-2"></i>Enregistrer les modifications
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Invitations sans compte -->
      <div class="modal fade show d-block" *ngIf="invitesFor" style="background:rgba(0,0,0,.5);overflow-y:auto" role="dialog" aria-modal="true">
        <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
          <div class="modal-content border-0 rounded-4">
            <div class="modal-header border-0 p-4 pb-2">
              <div>
                <h5 class="modal-title fw-bold"><i class="bi bi-link-45deg me-1"></i>Lien de la séance</h5>
                <div class="small text-muted">{{ invitesFor.title }}</div>
              </div>
              <button class="btn-close" aria-label="Fermer" (click)="closeInvites()"></button>
            </div>
            <div class="modal-body p-4 pt-2">
              <div *ngIf="!invites" class="text-center py-4"><div class="spinner-border text-primary"></div></div>
              <div *ngIf="invitesError" class="alert alert-danger py-2 small">{{ invitesError }}</div>
              <div *ngIf="invitesNotice" class="alert alert-info py-2 small" style="white-space:pre-line">{{ invitesNotice }}</div>

              <ng-container *ngIf="invites">
                <!-- Lien partagé -->
                <h6 class="fw-bold mt-1"><i class="bi bi-share me-2 text-primary"></i>Lien à partager</h6>
                <p class="small text-muted mb-2">Le même lien pour le professeur et les étudiants. Le professeur, connecté à son compte,
                  y entre en animateur ; les étudiants entrent en tapant leur nom, sans compte, et apparaissent dans les présences comme « invité ».</p>
                <ng-container *ngIf="invites.sharedLink && invites.sharedLinkActive; else noLink">
                  <div class="input-group mb-2">
                    <input class="form-control" [value]="invites.sharedLink" readonly aria-label="Lien d'invitation partagé" (focus)="$any($event.target).select()">
                    <button class="btn btn-primary" (click)="copy(invites.sharedLink!)"><i class="bi bi-clipboard me-1"></i>Copier</button>
                  </div>
                  <div class="d-flex flex-wrap gap-2 mb-4">
                    <a class="btn btn-sm btn-success" target="_blank" rel="noopener" [href]="whatsappUrl(invites.sharedLink!)">
                      <i class="bi bi-whatsapp me-1"></i>Envoyer par WhatsApp</a>
                    <button class="btn btn-sm btn-outline-secondary" [disabled]="invitesBusy" (click)="regenerateLink()">
                      <i class="bi bi-arrow-repeat me-1"></i>Nouveau lien</button>
                    <button class="btn btn-sm btn-outline-danger" [disabled]="invitesBusy" (click)="disableLink()">
                      <i class="bi bi-slash-circle me-1"></i>Désactiver</button>
                  </div>
                </ng-container>
                <ng-template #noLink>
                  <button class="btn btn-outline-primary mb-4" [disabled]="invitesBusy" (click)="enableLink()">
                    <i class="bi bi-link me-1"></i>{{ invites.sharedLink ? 'Réactiver le lien' : 'Créer le lien' }}</button>
                </ng-template>

                <!-- Admin : redonner à la séance un ancien lien déjà envoyé (séance supprimée, lien remplacé) -->
                <details *ngIf="authService.isAdmin" class="mb-4 small">
                  <summary class="text-primary"><i class="bi bi-arrow-counterclockwise me-1"></i>Remettre un ancien lien</summary>
                  <p class="text-muted mt-2 mb-2">Collez un lien déjà envoyé (WhatsApp, email…) : la séance le reprend et il fonctionne de nouveau.
                    Il remplace le lien actuel.</p>
                  <form class="input-group input-group-sm" (ngSubmit)="restoreLink()">
                    <input class="form-control" name="oldLink" [(ngModel)]="oldLink" aria-label="Ancien lien"
                           placeholder="https://…/classe/…">
                    <button class="btn btn-outline-primary" type="submit" [disabled]="invitesBusy || !oldLink.trim()">Remettre</button>
                  </form>
                </details>

                <!-- Invitations personnelles -->
                <h6 class="fw-bold border-top pt-3"><i class="bi bi-envelope me-2 text-primary"></i>Invitations personnelles par email</h6>
                <p class="small text-muted mb-2">Chaque personne reçoit son propre lien : on sait qui est entré, et ses présences et appels sont suivis à son nom.</p>
                <form class="row g-2 align-items-end mb-2" (ngSubmit)="addGuest()">
                  <div class="col-sm-5">
                    <label class="form-label small mb-1" for="guest-name">Nom</label>
                    <input id="guest-name" name="guestName" class="form-control form-control-sm" [(ngModel)]="guestName" placeholder="Prénom Nom">
                  </div>
                  <div class="col-sm-5">
                    <label class="form-label small mb-1" for="guest-email">Email</label>
                    <input id="guest-email" name="guestEmail" type="email" class="form-control form-control-sm" [(ngModel)]="guestEmail" placeholder="nom@exemple.com">
                  </div>
                  <div class="col-sm-2 d-grid">
                    <button type="submit" class="btn btn-sm btn-primary" [disabled]="invitesBusy || !guestEmail.trim()">Inviter</button>
                  </div>
                </form>
                <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
                  <button class="btn btn-sm btn-outline-primary" [disabled]="invitesBusy" (click)="guestFile.click()">
                    <span *ngIf="invitesBusy" class="spinner-border spinner-border-sm me-1"></span>
                    <i *ngIf="!invitesBusy" class="bi bi-upload me-1"></i>Importer une liste</button>
                  <span class="small text-muted">Excel, CSV, Word ou PDF avec les colonnes Nom et Email.</span>
                  <input #guestFile type="file" accept=".xlsx,.xls,.csv,.pdf,.docx,.doc" style="display:none" (change)="importGuests($event)">
                </div>

                <div *ngIf="!invites.guests.length" class="small text-muted">Aucune invitation personnelle pour le moment.</div>
                <div *ngIf="invites.guests.length" class="table-responsive" style="max-height:300px">
                  <table class="table table-sm align-middle mb-0">
                    <thead class="table-light sticky-top"><tr><th>Nom</th><th>Email</th><th>Envoi</th><th class="text-end">Actions</th></tr></thead>
                    <tbody>
                      <tr *ngFor="let g of invites.guests">
                        <td class="small">{{ g.name }}</td>
                        <td class="small text-muted">{{ g.email }}</td>
                        <td class="small">
                          <span *ngIf="g.emailSentAt" class="text-success"><i class="bi bi-check2 me-1"></i>{{ g.emailSentAt | date:'dd/MM HH:mm' }}</span>
                          <span *ngIf="!g.emailSentAt" class="text-danger"><i class="bi bi-exclamation-circle me-1"></i>non envoyé</span>
                        </td>
                        <td class="text-end text-nowrap">
                          <button class="btn btn-sm btn-link p-1" title="Copier son lien" [attr.aria-label]="'Copier le lien de ' + g.name" (click)="copy(g.link)"><i class="bi bi-clipboard"></i></button>
                          <button class="btn btn-sm btn-link p-1" title="Renvoyer l'email" [attr.aria-label]="'Renvoyer l’email à ' + g.name" [disabled]="invitesBusy" (click)="resendGuest(g)"><i class="bi bi-envelope-arrow-up"></i></button>
                          <button class="btn btn-sm btn-link p-1 text-danger" title="Retirer" [attr.aria-label]="'Retirer ' + g.name" [disabled]="invitesBusy" (click)="removeGuest(g)"><i class="bi bi-x-circle"></i></button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </ng-container>
            </div>
            <div class="modal-footer border-0 p-4 pt-0">
              <button class="btn btn-outline-secondary" (click)="closeInvites()">Fermer</button>
            </div>
          </div>
        </div>
      </div>

      <!-- Erreur inline player -->
      <div *ngIf="inlineError" class="alert alert-danger mt-3">
        <i class="bi bi-exclamation-circle me-2"></i>{{ inlineError }}
        <button class="btn-close float-end" (click)="inlineError=''"></button>
      </div>

      <!-- Confirm Delete Modal -->
      <div class="modal fade show d-block" *ngIf="deletingRecording" style="background:rgba(0,0,0,.5)">
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content border-0 rounded-4">
            <div class="modal-body p-4 text-center">
              <div style="font-size:2.5rem"><i class="bi bi-trash3"></i></div>
              <h5 class="fw-bold mt-2">Supprimer l'enregistrement ?</h5>
              <p class="text-muted">Cette action est irréversible. La vidéo sera définitivement supprimée.</p>
              <div class="d-flex gap-2 justify-content-center mt-3">
                <button class="btn btn-outline-secondary" (click)="deletingRecording = null">Annuler</button>
                <button class="btn btn-danger" (click)="deleteRecording()" [disabled]="deleteLoading">
                  <span *ngIf="deleteLoading" class="spinner-border spinner-border-sm me-1"></span>
                  Supprimer
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `
})
export class VirtualClassComponent implements OnInit {
  /** Pagination des listes. */
  classesPg = new Pager(9);
  classes: VirtualClass[] = [];
  loading = true;
  activeTab = 'upcoming';
  showCreateModal = false;
  deletingRecording: VirtualClass | null = null;
  deleteLoading = false;
  newClass: any = { title: '', description: '', scheduledAt: '', durationMinutes: 60 };
  newStudents: PickedStudent[] = [];
  newLevels = new Set<string>();
  newTeacherId: number | null = null;
  /** Autres cours au même horaire, chacun avec son professeur, ses étudiants et son lien. */
  parallelClasses: { title: string; teacherId: number | null; students: PickedStudent[]; levels: Set<string> }[] = [];
  creating = false;

  addParallel() {
    this.parallelClasses.push({ title: '', teacherId: null, students: [], levels: new Set<string>() });
  }

  removeParallel(i: number) { this.parallelClasses.splice(i, 1); }

  // --- Modifier une séance à venir (titre, durée) ---
  editing: VirtualClass | null = null;
  editTitle = '';
  editDuration = 60;
  editError = '';
  editSaving = false;

  openEdit(vc: VirtualClass) {
    this.editing = vc;
    this.editTitle = vc.title;
    this.editDuration = vc.durationMinutes;
    this.editError = '';
  }

  get editEndLabel(): string {
    if (!this.editing) return '';
    const end = new Date(new Date(this.editing.scheduledAt).getTime() + this.editDuration * 60000);
    return end.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  }

  async saveEdit() {
    const vc = this.editing;
    if (!vc || this.editSaving) return;
    const title = this.editTitle.trim();
    const duration = Math.round(Number(this.editDuration));
    if (!title) { this.editError = 'Saisissez le titre du cours.'; return; }
    if (!(duration >= 5 && duration <= 600)) { this.editError = 'La durée doit être comprise entre 5 et 600 minutes.'; return; }
    if (title === vc.title && duration === vc.durationMinutes) { this.editing = null; return; }
    const changes = [
      title !== vc.title ? `Titre : « ${vc.title} » → « ${title} »` : '',
      duration !== vc.durationMinutes ? `Durée : ${vc.durationMinutes} min → ${duration} min (fin à ${this.editEndLabel})` : ''
    ].filter(Boolean).join('\n');
    const ok = await this.dialogs.confirm({ title: 'Enregistrer les modifications ?', message: changes,
      icon: 'bi-pencil-square', confirmText: 'Oui, enregistrer' });
    if (!ok) return;
    this.editSaving = true;
    this.editError = '';
    this.http.put<VirtualClass>(`/api/teacher/virtual-classes/${vc.id}`, { title, durationMinutes: duration }).subscribe({
      next: updated => {
        this.editSaving = false;
        vc.title = updated.title;
        vc.durationMinutes = updated.durationMinutes;
        this.editing = null;
        this.dialogs.success('Séance modifiée', changes + '\n\nLe lien de la séance ne change pas.');
      },
      error: e => {
        this.editSaving = false;
        this.editError = e.error?.message || "Les modifications n'ont pas pu être enregistrées.";
      }
    });
  }
  teachers: { id: number; firstName: string; lastName: string; email: string }[] = [];
  teachersLoaded = false;
  createError = '';

  // Invitations sans compte (lien partagé, invitations personnelles)
  invitesFor: VirtualClass | null = null;
  invites: InvitesState | null = null;
  invitesBusy = false;
  invitesError = '';
  invitesNotice = '';
  guestName = '';
  guestEmail = '';

  // Inline player state
  playingVcId: number | null = null;
  loadingVcId: number | null = null;
  playingObjectUrl: string | null = null;
  videoIsPaused = true;
  inlineError = '';
  private currentVideoEl: HTMLVideoElement | null = null;

  howItWorks = [
    { icon: 'bi-calendar-event', title: 'Planifiez', desc: 'Les professeurs planifient des sessions en direct' },
    { icon: 'bi-camera-video', title: 'Rejoignez', desc: 'La visioconférence est intégrée à la plateforme, en un clic' },
    { icon: '⏺️', title: 'Enregistrez', desc: "Le professeur peut enregistrer la session" },
    { icon: 'bi-folder', title: 'Revoyez', desc: "Le cours enregistré reste disponible dans l'onglet Passées" }
  ];

  /** Professeur choisi dans le filtre (admin) ; null : tous. */
  teacherFilter: number | null = null;

  /** Professeurs des séances, pour le filtre. */
  get teacherOptions(): { id: number; name: string }[] {
    const byId = new Map<number, string>();
    this.classes.forEach(vc => { if (vc.teacherId != null) byId.set(vc.teacherId, vc.teacherName || 'Professeur'); });
    return [...byId].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  get filteredClasses(): VirtualClass[] {
    let now = new Date();
    return this.classes.filter(vc => {
      if (this.teacherFilter !== null && vc.teacherId !== this.teacherFilter) return false;
      if (this.activeTab === 'ongoing') return vc.status === 'ONGOING';
      // « À venir » tant que la séance n'est pas finie ; une fois l'heure de fin passée sans démarrage : « Non tenue » (Passées)
      if (this.activeTab === 'upcoming') return vc.status === 'SCHEDULED' && !this.isOverdue(vc);
      if (this.activeTab === 'past') return vc.status === 'COMPLETED' || this.isOverdue(vc);
      return true;
    });
  }

  /** Séance ouverte depuis le tableau de bord (?session=id), mise en évidence */
  highlightId: number | null = null;

  constructor(private http: HttpClient, private router: Router, private route: ActivatedRoute, public authService: AuthService,
              private dialogs: DialogService) {}

  ngOnInit() {
    const params = this.route.snapshot.queryParamMap;
    const tab = params.get('tab');
    if (tab === 'upcoming' || tab === 'ongoing' || tab === 'past') this.activeTab = tab;
    const session = Number(params.get('session')) || null;
    this.http.get<VirtualClass[]>('/api/virtual-classes').subscribe({
      next: (data) => { this.classes = data; this.loading = false; if (session) this.showSession(session); },
      error: () => {
        // Liste vide plutôt que des séances fictives : chacun ne voit que ses propres séances
        this.classes = [];
        this.loading = false;
      }
    });
  }

  /** Ouvre l'onglet et la page de la liste où se trouve la séance, puis la fait défiler à l'écran. */
  private showSession(id: number) {
    const vc = this.classes.find(c => c.id === id);
    if (!vc) return;
    this.activeTab = vc.status === 'ONGOING' ? 'ongoing' : (vc.status === 'COMPLETED' || this.isOverdue(vc)) ? 'past' : 'upcoming';
    const index = this.filteredClasses.findIndex(c => c.id === id);
    this.classesPg.page = Math.floor(Math.max(0, index) / this.classesPg.size) + 1;
    this.highlightId = id;
    setTimeout(() => document.getElementById('vc-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
    setTimeout(() => this.highlightId = null, 4000);
  }

  isOverdue(vc: VirtualClass): boolean {
    if (vc.status !== 'SCHEDULED') return false;
    const end = new Date(vc.scheduledAt).getTime() + (vc.durationMinutes || 0) * 60000;
    return end < Date.now();
  }

  /** Rapport de présence : professeur de la séance ou administrateur. */
  canSeeAttendance(vc: VirtualClass): boolean {
    if (this.authService.isAdmin) return true;
    const currentUserId = this.authService.currentUser?.id;
    return !!(this.authService.isTeacher && currentUserId && vc.teacherId === currentUserId);
  }

  /** Professeur de la séance ou administrateur, séance commencée ou terminée. */
  canImportRecording(vc: VirtualClass): boolean {
    // Cours déjà enregistré : plus besoin d'importer de vidéo
    if (vc.hasRecording) return false;
    if (vc.status !== 'ONGOING' && vc.status !== 'COMPLETED') return false;
    if (this.authService.isAdmin) return true;
    const currentUserId = this.authService.currentUser?.id;
    return !!(this.authService.isTeacher && currentUserId && vc.teacherId === currentUserId);
  }

  importingId: number | null = null;
  importProgress = 0;

  /** Envoie la vidéo choisie ; si la séance en a déjà une, propose de la placer avant (réunies) ou de la remplacer. */
  async importRecording(vc: VirtualClass, event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 600 * 1024 * 1024) {
      this.dialogs.toast(`Vidéo trop volumineuse (${Math.round(file.size / 1048576)} Mo, maximum 600 Mo).`, 'danger', 6000);
      return;
    }
    let position = 'replace';
    if (vc.hasRecording) {
      const before = await this.dialogs.confirm({
        title: 'Cette séance a déjà une vidéo',
        message: 'Placer la vidéo importée AVANT la vidéo existante ? Les deux seront réunies en une seule vidéo, dans cet ordre.',
        icon: 'bi-collection-play', tone: 'info', confirmText: 'Oui, placer avant', cancelText: 'Non'
      });
      if (before) position = 'before';
      else {
        const replace = await this.dialogs.confirm({
          title: 'Remplacer la vidéo existante ?',
          message: 'La vidéo existante sera supprimée et remplacée par celle-ci.',
          icon: 'bi-arrow-repeat', tone: 'danger', confirmText: 'Remplacer', cancelText: 'Annuler'
        });
        if (!replace) return;
      }
    }
    const body = new FormData();
    body.append('file', file, file.name);
    this.importingId = vc.id;
    this.importProgress = 0;
    this.http.post<VirtualClass>(`/api/teacher/virtual-classes/${vc.id}/recording/import`, body,
      { params: { position }, reportProgress: true, observe: 'events' }).subscribe({
      next: ev => {
        if (ev.type === HttpEventType.UploadProgress && ev.total) {
          this.importProgress = Math.round(100 * ev.loaded / ev.total);
        } else if (ev.type === HttpEventType.Response && ev.body) {
          const idx = this.classes.findIndex(c => c.id === vc.id);
          if (idx !== -1) this.classes[idx] = { ...this.classes[idx], ...ev.body };
          this.importingId = null;
          this.dialogs.toast(position === 'before'
            ? 'Vidéo importée : elle sera réunie avec la vidéo existante d\'ici quelques minutes.'
            : 'Vidéo du cours importée.', 'success', 6000);
        }
      },
      error: err => {
        this.importingId = null;
        this.dialogs.toast(err?.error?.message || 'Envoi impossible : vérifiez votre connexion puis réessayez.', 'danger', 6000);
      }
    });
  }

  /** Meilleure version à télécharger : MP4 dès qu'il est prêt (lisible partout), sinon l'original. */
  downloadUrl(vc: VirtualClass): string | null {
    return vc.recordingUrl ?? vc.recordingLightUrl ?? null;
  }

  /** Nom du fichier téléchargé : titre du cours et date, sans caractères interdits. */
  downloadName(vc: VirtualClass, light: boolean): string {
    const url = light ? vc.recordingLightUrl : this.downloadUrl(vc);
    const ext = (url?.match(/\.(mp4|webm|mkv|mov)(?:$|\?)/i)?.[1] || 'mp4').toLowerCase();
    const title = (vc.title || 'cours').replace(/[«»<>]/g, ' ').replace(/[\\/:*?"|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);
    const date = vc.scheduledAt ? String(vc.scheduledAt).slice(0, 10) : '';
    return `${title}${date ? ' - ' + date : ''}${light ? ' (version légère)' : ''}.${ext}`;
  }

  /** Supprimer la vidéo d'un cours enregistré : administration seulement. */
  canDelete(vc: VirtualClass): boolean {
    return vc.hasRecording && this.authService.isAdmin;
  }

  getTabLabel() { return { upcoming: 'à venir', ongoing: 'en cours', past: 'passée' }[this.activeTab] || ''; }
  getStatusLabel(s: string) { return { SCHEDULED: 'Planifiée', ONGOING: 'En direct', COMPLETED: 'Terminée', CANCELLED: 'Annulée' }[s] || s; }
  getStatusColor(s: string) { return { SCHEDULED: '#2b3ea8', ONGOING: '#ef4444', COMPLETED: '#10b981', CANCELLED: '#94a3b8' }[s] || '#2b3ea8'; }

  joinRoom(id: number) { this.router.navigate(['/virtual-class', id, 'room']); }

  toggleInlinePlay(vc: VirtualClass) {
    if (!vc.hasRecording) return;
    // En plein écran, les clics sur la barre de lecture native ne doivent pas relancer ou mettre en pause la vidéo
    if (document.fullscreenElement) return;

    if (this.playingVcId === vc.id) {
      // Même vidéo : toggle play/pause
      if (this.currentVideoEl) {
        if (this.videoIsPaused) {
          this.currentVideoEl.play();
        } else {
          this.currentVideoEl.pause();
        }
      }
      return;
    }

    // Nouvelle vidéo : arrêter la précédente et charger
    this.stopCurrentVideo();
    this.inlineError = '';
    this.playingVcId = vc.id;
    this.loadingVcId = vc.id;
    this.videoIsPaused = true;

    // Enregistrement en fichier : lecture en streaming (démarre tout de suite, version légère si la connexion est faible)
    const url = pickVideoUrl(vc.recordingUrl, vc.recordingLightUrl, vc.recordingHlsUrl);
    // Safari et iPhone ne lisent pas le WebM d'origine : la version MP4 est préparée juste après le cours
    if (url && /\.webm($|\?)/i.test(url) && !canPlayWebm()) {
      this.playingVcId = null;
      this.loadingVcId = null;
      this.inlineError = "Cette vidéo est encore en préparation pour Safari et iPhone. Réessayez dans quelques minutes, "
        + 'ou ouvrez-la avec Google Chrome.';
      return;
    }
    if (url && !url.startsWith('/api/')) {
      this.playingObjectUrl = url;
      return;
    }
    // Ancien enregistrement encore stocké en base : téléchargement avec le jeton de connexion
    this.http.get(`/api/virtual-classes/${vc.id}/recording`, { responseType: 'blob' }).subscribe({
      next: (blob) => {
        this.playingObjectUrl = URL.createObjectURL(blob);
      },
      error: () => {
        this.loadingVcId = null;
        this.playingVcId = null;
        this.inlineError = 'Impossible de charger la vidéo.';
      }
    });
  }

  onVideoError() {
    this.stopCurrentVideo();
    this.inlineError = 'Impossible de lire la vidéo. Vérifiez votre connexion puis réessayez.';
  }

  onVideoReady(event: Event) {
    // « canplay » revient après chaque avance rapide : on ne relance la lecture qu'à l'ouverture
    if (this.currentVideoEl === event.target) return;
    this.loadingVcId = null;
    this.currentVideoEl = event.target as HTMLVideoElement;
    this.currentVideoEl.play();
    this.videoIsPaused = false;
  }

  /** Vidéo en plein écran, avec la barre de lecture native (avance, retour, volume) pour bien la revoir. */
  openFullscreen(event: Event) {
    event.stopPropagation();
    const video = this.currentVideoEl;
    if (!video) return;
    video.controls = true;
    const iosVideo = video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    if (video.requestFullscreen) {
      const onChange = () => {
        if (document.fullscreenElement) return;
        video.controls = false;
        document.removeEventListener('fullscreenchange', onChange);
      };
      document.addEventListener('fullscreenchange', onChange);
      video.requestFullscreen().catch(() => {
        video.controls = false;
        document.removeEventListener('fullscreenchange', onChange);
      });
    } else if (iosVideo.webkitEnterFullscreen) {
      // iPhone : pas d'API plein écran standard sur les vidéos
      video.addEventListener('webkitendfullscreen', () => { video.controls = false; }, { once: true });
      iosVideo.webkitEnterFullscreen();
    }
  }

  private stopCurrentVideo() {
    if (this.currentVideoEl) {
      this.currentVideoEl.pause();
      this.currentVideoEl = null;
    }
    if (this.playingObjectUrl) {
      if (this.playingObjectUrl.startsWith('blob:')) URL.revokeObjectURL(this.playingObjectUrl);
      this.playingObjectUrl = null;
    }
    this.playingVcId = null;
    this.loadingVcId = null;
    this.videoIsPaused = true;
  }

  confirmDeleteRecording(vc: VirtualClass) { this.deletingRecording = vc; }

  deletingClassId: number | null = null;

  /** Admin : supprime la séance entière (enregistrement, présences et lien compris). */
  async deleteSession(vc: VirtualClass) {
    const live = vc.status === 'ONGOING' ? ' Elle est en direct : les participants seront déconnectés du lien.' : '';
    const ok = await this.dialogs.confirmDelete('la séance « ' + vc.title + ' »',
      'Son enregistrement, ses présences et son lien seront supprimés définitivement.' + live);
    if (!ok) return;
    if (this.playingVcId === vc.id) this.stopCurrentVideo();
    this.deletingClassId = vc.id;
    this.http.delete(`/api/admin/virtual-classes/${vc.id}`).subscribe({
      next: () => {
        this.classes = this.classes.filter(c => c.id !== vc.id);
        this.deletingClassId = null;
        this.dialogs.toast('Séance supprimée.');
      },
      error: e => {
        this.deletingClassId = null;
        this.dialogs.toast(e.error?.message || 'Impossible de supprimer la séance.', 'danger');
      }
    });
  }

  deleteRecording() {
    if (!this.deletingRecording) return;
    this.deleteLoading = true;
    const vc = this.deletingRecording;
    this.http.delete<VirtualClass>(`/api/teacher/virtual-classes/${vc.id}/recording`).subscribe({
      next: (updated) => {
        const idx = this.classes.findIndex(c => c.id === vc.id);
        if (idx !== -1) this.classes[idx] = { ...this.classes[idx], ...updated };
        this.deleteLoading = false;
        this.deletingRecording = null;
      },
      error: () => {
        this.deleteLoading = false;
        this.deletingRecording = null;
      }
    });
  }

  /** Le cours n'est pas encore à son heure (séance à venir). */
  isBeforeStart(vc: VirtualClass): boolean {
    return vc.status === 'SCHEDULED' && !!vc.scheduledAt && new Date(vc.scheduledAt).getTime() > Date.now();
  }

  /**
   * Démarre la séance. Avant l'heure prévue (administrateurs compris) : fenêtre de confirmation,
   * le cours ne démarre en avance que sur « Démarrer maintenant ».
   */
  async startSession(vc: VirtualClass, askEarly = false) {
    let early = false;
    if (askEarly || this.isBeforeStart(vc)) {
      const when = new Date(vc.scheduledAt).toLocaleString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
      early = await this.dialogs.confirm({
        title: 'Le cours n\'a pas encore commencé',
        message: '« ' + vc.title + ' » est prévu le ' + when + '. Voulez-vous le démarrer maintenant, avant l\'heure ?',
        icon: 'bi-clock',
        confirmText: 'Démarrer maintenant',
        cancelText: 'Attendre l\'heure'
      });
      if (!early) return;
    }
    const params: Record<string, string> = { status: 'ONGOING' };
    if (early) params['early'] = 'true';
    this.http.put<VirtualClass>(`/api/teacher/virtual-classes/${vc.id}/status`, {}, { params }).subscribe({
      next: () => { vc.status = 'ONGOING'; this.joinRoom(vc.id); },
      error: e => {
        // L'heure n'est pas encore venue selon le serveur (horloge de l'appareil en avance) : on redemande
        if (e?.error?.tooEarly && !early) { this.startSession(vc, true); return; }
        this.joinRoom(vc.id);
      }
    });
  }

  /** Séance en cours remise « À venir » (démarrée par erreur ou trop tôt) : le direct en cours s'arrête. */
  async backToScheduled(vc: VirtualClass) {
    const ok = await this.dialogs.confirm({
      title: 'Remettre « ' + vc.title + ' » en « À venir » ?',
      message: 'La séance n\'est plus en cours : le direct s\'arrête et les participants devront attendre qu\'elle soit redémarrée. '
        + 'Le lien et l\'enregistrement déjà envoyé sont gardés.'
        + (this.isOverdue({ ...vc, status: 'SCHEDULED' }) ? ' Son heure de fin est déjà passée : elle apparaîtra dans « Passées » (non tenue).' : ''),
      icon: 'bi-calendar3',
      confirmText: 'Remettre en « À venir »'
    });
    if (!ok) return;
    this.http.put<VirtualClass>(`/api/teacher/virtual-classes/${vc.id}/status`, {}, { params: { status: 'SCHEDULED' } }).subscribe({
      next: () => {
        vc.status = 'SCHEDULED';
        this.dialogs.toast('Séance remise dans « À venir ».', 'success');
      },
      error: e => this.dialogs.toast(e?.error?.message || 'Impossible de changer le statut de la séance.', 'danger')
    });
  }

  /** Remet en direct une séance terminée : le même lien fonctionne de nouveau pour tous. */
  async reopenSession(vc: VirtualClass) {
    const ok = await this.dialogs.confirm({
      title: 'Rouvrir « ' + vc.title + ' » ?',
      message: 'La séance repasse en direct et le même lien fonctionne de nouveau pour le professeur et les étudiants.'
        + (vc.hasRecording ? ' Attention : un nouvel enregistrement remplacera la vidéo actuelle.' : ''),
      icon: 'bi-arrow-counterclockwise',
      confirmText: 'Rouvrir'
    });
    if (ok) this.startSession(vc);
  }

  openCreate() {
    this.showCreateModal = true;
    this.createError = '';
    if (this.teachersLoaded) return;
    this.http.get<{ id: number; firstName: string; lastName: string; email: string }[]>('/api/admin/users/teachers').subscribe({
      next: list => {
        this.teachers = [...list].sort((a, b) => `${a.lastName} ${a.firstName}`.localeCompare(`${b.lastName} ${b.firstName}`, 'fr'));
        this.teachersLoaded = true;
      },
      error: () => { this.createError = 'Impossible de charger la liste des professeurs.'; }
    });
  }

  async createClass() {
    if (this.creating) return;
    if (!this.newClass.title?.trim()) { this.createError = 'Saisissez le titre du cours.'; return; }
    if (!this.newClass.scheduledAt) { this.createError = "Choisissez la date et l'heure de la séance."; return; }
    if (!(this.newClass.durationMinutes > 0)) { this.createError = 'Saisissez une durée en minutes.'; return; }
    if (!this.newTeacherId) {
      this.createError = 'Choisissez le professeur qui anime la séance.';
      return;
    }
    const all = [
      { title: this.newClass.title, description: this.newClass.description, teacherId: this.newTeacherId,
        students: this.newStudents, levels: this.newLevels },
      ...this.parallelClasses.map(p => ({ title: p.title, description: '', teacherId: p.teacherId, students: p.students, levels: p.levels }))
    ];
    const incomplete = all.findIndex(c => !c.title?.trim() || !c.teacherId);
    if (incomplete >= 0) {
      this.createError = `Classe simultanée n° ${incomplete + 1} : saisissez le titre du cours et choisissez son professeur.`;
      return;
    }
    // Un professeur ne peut pas animer deux cours en même temps
    const ids = all.map(c => c.teacherId);
    if (new Set(ids).size !== ids.length) {
      this.createError = 'Le même professeur est choisi pour deux classes au même horaire : choisissez un professeur différent pour chaque cours.';
      return;
    }

    if (all.length > 1) {
      const name = (id: number | null) => { const t = this.teachers.find(x => x.id === id); return t ? `${t.firstName} ${t.lastName}` : 'Professeur'; };
      const ok = await this.dialogs.confirm({
        title: `Créer ${all.length} classes simultanées ?`,
        message: all.map(c => `• ${c.title} — ${name(c.teacherId)}`).join('\n')
          + `\n\nMême horaire (${new Date(this.newClass.scheduledAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}), `
          + `même durée (${this.newClass.durationMinutes} min). Chaque classe aura son propre lien.`,
        icon: 'bi-collection-play', confirmText: `Oui, créer les ${all.length} classes`
      });
      if (!ok) return;
    }

    this.creating = true;
    this.createError = '';
    const created: VirtualClass[] = [];
    for (const c of all) {
      const formData = new FormData();
      const data = { title: c.title.trim(), description: c.description, scheduledAt: this.newClass.scheduledAt,
        durationMinutes: this.newClass.durationMinutes, targetLevels: [...c.levels].join(',') };
      formData.append('class', new Blob([JSON.stringify(data)], { type: 'application/json' }));
      if (c.students.length) formData.append('studentList', studentsCsv(c.students));
      formData.append('teacherId', String(c.teacherId));
      try {
        const vc = await firstValueFrom(this.http.post<VirtualClass>('/api/teacher/virtual-classes', formData));
        created.push(vc);
        this.classes.unshift(vc);
      } catch (e: any) {
        this.creating = false;
        this.createError = `« ${c.title} » n'a pas été créée : ${e?.error?.message || 'vérifiez les informations et la liste des étudiants.'}`
          + (created.length ? ` Déjà créée(s) : ${created.map(v => v.title).join(', ')}.` : '');
        // Les classes déjà créées sont retirées du formulaire : « Créer » reprend là où l'envoi s'est arrêté
        const [first, ...rest] = all.slice(created.length);
        this.newClass.title = first.title; this.newClass.description = first.description;
        this.newTeacherId = first.teacherId; this.newStudents = first.students; this.newLevels = first.levels;
        this.parallelClasses = rest.map(r => ({ title: r.title, teacherId: r.teacherId, students: r.students, levels: r.levels }));
        return;
      }
    }

    this.creating = false;
    this.showCreateModal = false;
    this.newClass = { title: '', description: '', scheduledAt: '', durationMinutes: 60 };
    this.newStudents = [];
    this.newLevels = new Set();
    this.newTeacherId = null;
    this.parallelClasses = [];
    this.createError = '';
    if (created.length === 1) {
      // Le lien unique à envoyer au professeur et aux étudiants
      this.openInvites(created[0]);
      return;
    }
    await this.dialogs.success(`${created.length} classes simultanées créées`,
      created.map(v => `• ${v.title} — ${v.teacherName || 'Professeur'}`).join('\n')
      + "\n\nChaque classe a son propre lien : ouvrez « Lien de la séance » sur sa carte pour l'envoyer à son professeur et à ses étudiants.");
  }

  // --- Invitations sans compte ---

  openInvites(vc: VirtualClass) {
    this.invitesFor = vc;
    this.invites = null;
    this.invitesError = '';
    this.invitesNotice = '';
    this.http.get<InvitesState>(`/api/teacher/virtual-classes/${vc.id}/invites`).subscribe({
      next: st => this.setInvites(st),
      error: e => this.invitesError = e.error?.message || 'Impossible de charger les invitations.'
    });
  }

  closeInvites() { this.invitesFor = null; this.invites = null; }

  private setInvites(st: InvitesState) {
    this.invites = st;
    if (this.invitesFor) {
      this.invitesFor.guestCount = st.guests.length;
      this.invitesFor.sharedLinkActive = !!st.sharedLink && st.sharedLinkActive;
    }
  }

  private invitesCall(request: Observable<any>, done?: () => void) {
    this.invitesBusy = true;
    this.invitesError = '';
    request.subscribe({
      next: (st: any) => { this.invitesBusy = false; this.setInvites(st); done?.(); },
      error: e => { this.invitesBusy = false; this.invitesError = e.error?.message || 'Action impossible. Réessayez.'; }
    });
  }

  oldLink = '';

  restoreLink() {
    this.invitesCall(this.http.post(`/api/admin/virtual-classes/${this.invitesFor!.id}/invites/link/restore`, { link: this.oldLink }),
      () => { this.oldLink = ''; this.dialogs.toast('Ancien lien remis en service.'); });
  }

  enableLink() {
    this.invitesCall(this.http.post(`/api/teacher/virtual-classes/${this.invitesFor!.id}/invites/link`, {}));
  }

  async regenerateLink() {
    const ok = await this.dialogs.confirm({ title: 'Créer un nouveau lien ?', tone: 'warning', confirmText: 'Nouveau lien',
      message: 'L\'ancien lien n\'ouvrira plus la séance. Il faudra partager le nouveau.' });
    if (!ok) return;
    this.invitesCall(this.http.post(`/api/teacher/virtual-classes/${this.invitesFor!.id}/invites/link`, {}, { params: { regenerate: 'true' } }),
      () => this.dialogs.toast('Nouveau lien créé.'));
  }

  async disableLink() {
    const ok = await this.dialogs.confirm({ title: 'Désactiver le lien ?', tone: 'danger', confirmText: 'Désactiver',
      message: 'Plus personne ne pourra entrer avec ce lien. Les invitations personnelles restent valables.' });
    if (!ok) return;
    this.invitesCall(this.http.delete(`/api/teacher/virtual-classes/${this.invitesFor!.id}/invites/link`));
  }

  addGuest() {
    if (!this.guestEmail.trim()) return;
    this.sendGuests([{ name: this.guestName.trim(), email: this.guestEmail.trim() }], () => { this.guestName = ''; this.guestEmail = ''; });
  }

  /** Liste importée (même lecture que pour les étudiants), puis invitations envoyées. */
  importGuests(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.invitesBusy = true;
    this.invitesError = '';
    this.invitesNotice = '';
    const fd = new FormData();
    fd.append('file', file);
    this.http.post<any>('/api/teacher/qcms/parse-students', fd).subscribe({
      next: res => {
        this.invitesBusy = false;
        const people = (res.students || []).map((x: any) => toPickedStudent(x))
          .filter((p: PickedStudent) => p.email.trim())
          .map((p: PickedStudent) => ({ name: `${p.firstName} ${p.lastName}`.trim() || p.name, email: p.email.trim() }));
        if (!people.length) { this.invitesError = 'Aucune personne avec un email trouvée dans ce fichier.'; return; }
        this.sendGuests(people);
      },
      error: err => {
        this.invitesBusy = false;
        this.invitesError = err.error?.error || err.error?.message || 'Erreur lors de la lecture du fichier.';
      }
    });
  }

  private sendGuests(guests: { name: string; email: string }[], done?: () => void) {
    this.invitesBusy = true;
    this.invitesError = '';
    this.invitesNotice = '';
    this.http.post<{ invites: InvitesState; added: number; skipped: InviteFailure[]; emailFailed: InviteFailure[] }>(
      `/api/teacher/virtual-classes/${this.invitesFor!.id}/invites/guests`, { guests }).subscribe({
      next: r => {
        this.invitesBusy = false;
        this.setInvites(r.invites);
        const lines = [`${r.added} invitation(s) créée(s).`];
        if (r.emailFailed.length) lines.push(`Email non envoyé à ${r.emailFailed.length} personne(s) : ${r.emailFailed[0].reason}. Copiez leur lien ou renvoyez l'email.`);
        if (r.skipped.length) lines.push(`Écartées : ${r.skipped.map(f => `${f.email || f.name} (${f.reason})`).join(' ; ')}`);
        this.invitesNotice = lines.join('\n');
        if (r.added && !r.emailFailed.length) this.dialogs.toast(`${r.added} invitation(s) envoyée(s) par email.`);
        done?.();
      },
      error: e => { this.invitesBusy = false; this.invitesError = e.error?.message || 'Invitations non créées. Réessayez.'; }
    });
  }

  resendGuest(g: GuestInvite) {
    this.invitesCall(this.http.post(`/api/teacher/virtual-classes/${this.invitesFor!.id}/invites/guests/${g.id}/resend`, {}),
      () => this.dialogs.toast(`Email renvoyé à ${g.email}.`));
  }

  async removeGuest(g: GuestInvite) {
    const ok = await this.dialogs.confirm({ title: `Retirer ${g.name} ?`, tone: 'danger', confirmText: 'Retirer',
      message: 'Son lien personnel n\'ouvrira plus la séance.' });
    if (!ok) return;
    this.invitesCall(this.http.delete(`/api/teacher/virtual-classes/${this.invitesFor!.id}/invites/guests/${g.id}`));
  }

  copy(text: string) {
    navigator.clipboard?.writeText(text).then(
      () => this.dialogs.toast('Lien copié.'),
      () => this.dialogs.toast('Copie impossible : sélectionnez le lien et copiez-le.', 'warning'));
  }

  whatsappUrl(link: string): string {
    const title = this.invitesFor?.title ?? 'Classe virtuelle';
    return 'https://wa.me/?text=' + encodeURIComponent(`Classe virtuelle « ${title} » : rejoignez la séance ici ${link}`);
  }
}
