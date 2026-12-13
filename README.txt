STARLINK – TWO-STAGE TELEGRAM VERIFICATION (POSTGRESQL VERSION)

FILES
- index.html: customer website, Pages 1–6, submits both verification stages and waits for admin decisions.
- server.js: Express backend, Telegram bot callback handler, and PostgreSQL persistence.
- package.json: Node.js dependencies and start command.
- .env.example: template for local private configuration.
- .gitignore: excludes node_modules and the private .env file.

GITHUB / RENDER DEPLOYMENT
1. Upload all files in this folder to your GitHub repository root (including index.html, server.js, package.json, .gitignore, README.txt and .env.example).
2. In Render, use the Node web service connected to that repository.
3. Build command: npm install
4. Start command: npm start
5. In Render Environment, add DATABASE_URL using your existing Render PostgreSQL connection string.
6. Also add TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_CHAT_ID.
7. Deploy. The server automatically creates these tables if they do not exist:
   - starlink_registrations
   - starlink_verification_requests
8. Open https://YOUR-RENDER-SERVICE/health. Expected response includes ok:true and database:"connected".

TELEGRAM ACTIONS
FIRST VERIFICATION (Page 4):
- APPROVE: customer proceeds to Page 5.
- WRONG YEAR: customer returns to year entry on Page 4.
- REJECT: customer returns to Page 1.

SECOND VERIFICATION (Page 5):
- APPROVE: customer proceeds to Page 6, with no error message.
- WRONG YEAR: customer returns to year entry on Page 4.
- WRONG DDMM: customer returns to DDMM entry on Page 5.
- INVALID DDMM: customer returns to phone-number entry on Page 4.
- No REJECT button in second verification.

DATABASE
Both stages are linked using one registration UUID. Each verification request and admin decision is stored in PostgreSQL. The database tables are created automatically at server startup; no manual SQL setup is required.

SECURITY
- Do not commit a real .env file or put the Telegram bot token in index.html.
- Configure secrets only in Render Environment Variables.
- Keep the Telegram admin chat private and restricted.
- Do not use this system to collect passwords, payment PINs, or one-time security codes.
- Before public launch, restrict API access/rate and add any required customer privacy notice.


LATEST LANGUAGE UPDATE
The Page 5 70-second countdown label now follows the country selection: DRC displays “TEMPS RESTANT : 70 SECONDES”; Zambia displays “TIME REMAINING: 70 SECONDS”. The countdown duration and expiry behavior remain 70 seconds.
