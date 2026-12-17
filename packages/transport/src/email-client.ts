import { Resend } from 'resend';
import { createLogger } from '../../common/src/logger';
import type { EmailResult, SendEmailOptions } from '../../common/src/types';

const logger = createLogger('email-client');

export class EmailClient {
  private client: Resend;
  private defaultFrom: string;

  constructor(apiKey: string, defaultFrom: string) {
    this.client = new Resend(apiKey);
    this.defaultFrom = defaultFrom;
    logger.info('Email client initialized', { from: defaultFrom });
  }

  async sendEmail(options: SendEmailOptions): Promise<EmailResult> {
    const to = Array.isArray(options.to) ? options.to : [options.to];
    const from = options.from || this.defaultFrom;

    logger.info('Sending email', {
      to,
      from,
      subject: options.subject,
      hasHtml: !!options.html,
    });

    const { data, error } = await this.client.emails.send({
      from,
      to,
      subject: options.subject,
      text: options.text,
      html: options.html,
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    });

    if (error || !data?.id) {
      logger.error('Error sending email', error || new Error('Email provider returned no message id'), {
        to,
        from,
        subject: options.subject,
      });
      throw new Error(error?.message || 'Failed to send email');
    }

    logger.info('Email sent successfully', { id: data.id, to, from });

    return {
      id: data.id,
      from,
      to,
      subject: options.subject,
    };
  }
}

export function createEmailClient(): EmailClient {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;

  if (!apiKey || !from) {
    throw new Error('Missing required email environment variables: RESEND_API_KEY and EMAIL_FROM');
  }

  return new EmailClient(apiKey, from);
}
