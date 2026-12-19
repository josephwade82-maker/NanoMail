export interface SessionUser {
  forgejoUserId: string;
  login: string;
  name: string;
  email: string;
  local: string;
  address: string;
  avatar: string;
}

export type MailFolder = 'inbox' | 'junk' | 'sent';

export interface MailSummary {
  id: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
  size: number;
}

export interface MailboxPage {
  messages: MailSummary[];
  total: number;
  unread: number;
  page: number;
  pageSize: number;
  totalPages: number;
  snapshot: string | null;
  olderMarker: string | null;
  newerMarker: string | null;
  rangeStart: number;
  rangeEnd: number;
}

export interface MailAttachment {
  filename: string;
  contentType: string;
  size: number;
  index: number;
}

export interface MailMessage extends MailSummary {
  folder: MailFolder;
  cc: string;
  messageId: string;
  textBody: string;
  htmlBody: string;
  attachments: MailAttachment[];
}

export interface StorageInfo {
  used: number;
  total: number;
  free: number;
  percent: number;
  lowSpace: boolean;
}
