import { Component, Inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DIALOG_DATA, DialogRef } from '../../core/services/dialog.service';

export type LeaveChoice = 'end' | 'schedule' | 'leave';

/**
 * Administrateur qui quitte une séance en cours : la terminer, la remettre « À venir », ou juste quitter
 * (elle reste « En cours » pour les autres).
 */
@Component({
  selector: 'app-leave-choice',
  standalone: true,
  imports: [CommonModule],
  template: `
    <p class="mb-3">« {{ data.title }} » est en cours. Que voulez-vous faire en quittant la salle ?</p>
    <div class="d-grid gap-2">
      <button class="btn btn-danger text-start" (click)="ref.close('end')">
        <i class="bi bi-stop-circle me-2"></i><strong>Terminer la séance</strong>
        <small class="d-block fw-normal opacity-75">Elle passe dans « Passées » ; l'enregistrement est gardé.</small>
      </button>
      <button class="btn btn-outline-primary text-start" [disabled]="data.broadcasting" (click)="ref.close('schedule')">
        <i class="bi bi-calendar3 me-2"></i><strong>Remettre en « À venir »</strong>
        <small class="d-block fw-normal opacity-75">{{ data.broadcasting
          ? 'Arrêtez d’abord votre diffusion.'
          : 'Le direct s’arrête ; elle pourra être redémarrée plus tard avec le même lien.' }}</small>
      </button>
      <button class="btn btn-outline-secondary text-start" (click)="ref.close('leave')">
        <i class="bi bi-box-arrow-left me-2"></i><strong>Juste quitter</strong>
        <small class="d-block fw-normal opacity-75">La séance reste « En cours » pour le professeur et les étudiants.</small>
      </button>
      <button class="btn btn-link text-muted" (click)="ref.close()">Rester dans la salle</button>
    </div>
  `
})
export class LeaveChoiceComponent {
  constructor(public ref: DialogRef<LeaveChoice>, @Inject(DIALOG_DATA) public data: { title: string; broadcasting: boolean }) {}
}
