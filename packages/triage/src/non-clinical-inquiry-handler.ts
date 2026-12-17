import { createLogger } from '../../common/src/logger';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';

const logger = createLogger('non-clinical-handler');

export type InquiryType = 'aide_hours' | 'supplies' | 'eligibility' | 'transportation' | 'billing';

export class NonClinicalInquiryHandler {
  
  /**
   * Handle a non-clinical inquiry from a patient
   */
  async handleInquiry(
    patientId: string, 
    inquiryType: InquiryType, 
    transcript: string
  ): Promise<{ reply: string; taskId?: string }> {
    
    logger.info('Handling non-clinical inquiry', { patientId, inquiryType });

    let reply = '';
    let taskDescription = '';
    let teamMember = 'Social Worker';

    switch (inquiryType) {
      case 'aide_hours':
        reply = "Home health aide hours are coordinated through our partner agency. I've made a note for our social worker to call you back about this schedule.";
        taskDescription = `Patient inquired about aide hours: "${transcript}"`;
        teamMember = 'Social Worker';
        break;
        
      case 'supplies':
        reply = "I can help with supply requests. I've added this to your care manager's list to approve the order.";
        taskDescription = `Patient requested supplies: "${transcript}"`;
        teamMember = 'Case Manager';
        break;
        
      case 'transportation':
        reply = "For transportation to medical appointments, we usually need 48 hours notice. I'll have the coordination team check availability for you.";
        taskDescription = `Transportation request: "${transcript}"`;
        teamMember = 'Admin Coordinator';
        break;
        
      default:
        reply = "I've noted your question and will have a team member follow up with you shortly.";
        taskDescription = `General non-clinical inquiry: "${transcript}"`;
        teamMember = 'Case Manager';
    }

    // Create a task (PendingItem) for the team
    const task = await pendingItemRepository.create({
      patientId,
      itemType: 'follow_up_call',
      description: `[${teamMember}] ${taskDescription}`,
      status: 'pending',
      dueDate: new Date().toISOString().split('T')[0] // Due today
    });

    return {
      reply,
      taskId: task.id
    };
  }
}

export const nonClinicalInquiryHandler = new NonClinicalInquiryHandler();

