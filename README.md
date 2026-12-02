# Huddle: real-time chat rooms (version 2)

Live chat where people sign up, create rooms, and talk to each other in real time.

## What is included
- **Accounts and login**: username and password (passwords are stored hashed with bcrypt). Logins last 30 days.
- **Permanent storage**: users, rooms, messages and images are saved in a SQLite database and survive restarts.
- **Rooms anyone can create**: public rooms, or private rooms protected by a password. Private rooms are hidden from people who do not have access. Invite links look like `/?room=my-room`.
- **Image sharing**: JPG, PNG, GIF or WebP up to 5 MB. Files are checked by their real contents, not just their name.
- **Moderation**:
  - Room owners can delete any message, remove people, ban and unban people, and delete their room.
  - Anyone can delete their own messages.
  - **Admins** can do all of the above in every room, and can suspend or restore any account (Accounts button in the sidebar).
  - The first account you create becomes the admin. You can also set `ADMIN_USERNAME` (see below).
- Real-time messages, online lists, typing indicator, join/leave notices, phone-friendly layout.
- Safety basics: login and upload rate limits, message rate limit, security headers, text always displayed as plain text.

## Run on your computer
1. Install Node.js 18 or newer from https://nodejs.org
2. In this folder:
   ```
   npm install
   npm start
   ```
3. Open http://localhost:3000. **Create your account first: it becomes the admin.**
4. Open a second browser (or a private window), create another account, and chat.

## Put it online
Huddle needs a host that runs Node.js **and has a persistent disk (volume)**. The database and uploaded images are stored on disk, so a host with temporary storage will erase them on every redeploy.

1. Upload this folder to a GitHub repository.
2. Create a web service on a Node.js host that supports persistent disks (for example Render, Railway or Fly.io, or your own VPS).
3. Build command: `npm install`. Start command: `npm start`.
4. Attach a persistent disk and set the environment variable `DATA_DIR` to the disk's mount path (for example `/data`).
5. Set `JWT_SECRET` to a long random string, so logins stay valid across redeploys.
6. Open your public URL, create your account (it becomes the admin), and share the link.

Use HTTPS (hosts provide it automatically) so passwords are encrypted in transit.

## Settings (environment variables)
| Name | Purpose | Default |
|---|---|---|
| `PORT` | Port to listen on | 3000 |
| `DATA_DIR` | Folder for the database, uploads and secret | `./data` |
| `JWT_SECRET` | Secret that signs login tokens | generated and saved in `DATA_DIR` |
| `ADMIN_USERNAME` | Make this username an admin (on start and when it registers) | none |
| `TRUST_PROXY` | Number of proxies in front of the app (for correct rate limits) | 1 |

## Backups
Copy the whole `DATA_DIR` folder (it holds `huddle.db`, `uploads/` and the secret).

## Known limits and next steps
- Runs on a single server. For many thousands of users, move to PostgreSQL and add the Socket.IO Redis adapter.
- No email, password reset or email verification yet. An admin cannot reset a forgotten password.
- Images are stored on the server disk. For heavy use, move them to cloud storage (such as S3).
- Moderation is manual. Reports, automatic word filters and muting are possible additions.
