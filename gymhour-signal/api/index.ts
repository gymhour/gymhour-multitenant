import { waitUntil } from '@vercel/functions';
import { smtpMail } from '../src/alerts.js';
import { createApp } from '../src/app.js';
import { database } from '../src/db.js';

const handle = createApp({ db: database, sendMail: smtpMail, background: waitUntil });

export default { fetch: handle };
