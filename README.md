# BookNook Server

The BookNook backend is a standalone Express API using the MongoDB Native Driver.

## Requirements

- Node.js 20.19 or newer (required by the installed MongoDB Node.js driver)
- A MongoDB deployment, such as MongoDB Atlas

## Setup

Install dependencies and create a local environment file without replacing an existing one:

```powershell
npm install
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Configure these values in the server's private `.env` for local development and in **Render → your Web Service → Environment** for production:

| Variable | Required | Configure in | Purpose |
| --- | --- | --- | --- |
| `MONGODB_URI` | Yes | Local `.env`; Render Environment | Atlas connection URI. Treat it as a secret. |
| `MONGODB_DB_NAME` | Yes | Local `.env`; Render Environment | Explicit database name used by BookNook and Better Auth. |
| `CLIENT_URL` | Yes | Local `.env`; Render Environment | Exact frontend origin allowed by CORS and Better Auth. |
| `BETTER_AUTH_URL` | Yes | Local `.env`; Render Environment | Public Better Auth origin and JWT issuer; for this deployment, use the frontend origin because Vercel proxies `/api/*` to Render. |
| `PORT` | No | Render supplies it; optional in local `.env` | HTTP port. The local default is `8000`; do not hardcode a production port. |
| `IMGBB_API_KEY` | Only for real book image uploads | Local `.env`; Render Environment | Server-side ImgBB API key. The key is not exposed to browser code. |

Generate a Better Auth secret locally, for example with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. Enter it directly into the private Render environment settings; do not put it in the frontend, source code, Git, or chat. Never commit `.env`.

Google sign-in is enabled only when both Google variables are set. The implementation uses `BETTER_AUTH_URL` to construct the callback, so the production redirect URI is `<BETTER_AUTH_URL>/api/auth/callback/google`. For local development it is `http://localhost:3000/api/auth/callback/google`. See [Google OAuth (optional)](#google-oauth-optional) for setup.

Better Auth stores users, sessions, accounts, verifications, and signing keys in the existing `MONGODB_DB_NAME` database. It does not create a separate authentication database.

## MongoDB Atlas configuration

1. In MongoDB Atlas, create or select a project and create a cluster. Choose a deployment that supports multi-document transactions; transactions require a replica set or sharded cluster, not a standalone server. Confirm transaction support for the selected Atlas tier.
2. Under **Security → Database Access**, create a dedicated database user for the application. Grant the minimum required role, `readWrite` on the BookNook database. Do not use your Atlas console account as the application user.
3. Under **Security → Network Access**, add the Render service's outbound IP addresses/ranges. Use fixed outbound IPs if available for your Render plan; avoid `0.0.0.0/0` for production. Add your development machine's current public IP only if you need local development access, and remove temporary access when no longer needed.
4. In the cluster, choose **Connect → Drivers**, select the Node.js driver, and copy the `mongodb+srv://` URI. Replace its username/password placeholders with the database user's credentials; URL-encode special characters in the password.
5. In Render's private environment settings, set `MONGODB_URI` to that URI and `MONGODB_DB_NAME` to the intended database name (for example, `booknook`). The application selects this database explicitly, so the URI does not need to contain a database name.
6. On startup the backend connects and pings the selected database. The application uses `books` and `borrows`; Better Auth stores its own collections in the same database. Do not manually create collections unless operational policy requires it.

Borrow and return operations use transactions to keep loan records and available-copy counts consistent. A local standalone `mongod` is therefore not sufficient for testing those operations against a real database.

## Development

```sh
npm run dev
```

The server validates its environment settings and verifies the MongoDB connection before listening. Better Auth handles `/api/auth/*`; `GET /api/me` requires a Better Auth JWT verified against its JWKS endpoint. `GET /` and `GET /health` return the API liveness response. Unhandled request errors are returned through centralized error middleware, and `SIGINT`/`SIGTERM` gracefully close the HTTP server and MongoDB connection.

## API

Book creation, updates, deletion, catalog-detail requests, and all borrowing endpoints require a Better Auth JWT in the `Authorization: Bearer <token>` header. `GET /api/books` is public: without a token it lists explicitly shared books, and with a token it lists the signed-in user's books. `GET /api/books/:id` is also public for shared books; an owner can access their own book with a token.

| Method and path | Behavior |
| --- | --- |
| `GET /api/books` | Publicly list shared books, or list the signed-in user's books with a JWT |
| `GET /api/books/:id` | Get an explicitly shared book publicly, or an owned book with a JWT |
| `POST /api/books` | Create a book with required `title`, `author`, and `category`; `image`, `availableCopies`, `totalCopies`, `description`, and `isShared` are optional |
| `PATCH /api/books/:id` | Update supplied fields on an owned book |
| `DELETE /api/books/:id` | Delete an owned book if it has no active loans |
| `GET /api/books/catalog` | List books owners have explicitly shared |
| `GET /api/books/catalog/:id` | Get a shared book |
| `GET /api/borrows` | List the signed-in user's borrowing history |
| `POST /api/borrows` | Borrow a shared book; body accepts only `bookId` |
| `PATCH /api/borrows/:id/return` | Return the user's active loan |
| `DELETE /api/borrows/:id` | Return the user's active loan without deleting its history |

Books are private by default. Book creation and updates validate field types and lengths; the authenticated user ID, not a client-supplied ID, determines ownership. Borrowing and returning use MongoDB transactions and atomic stock updates. The database must support transactions, such as a MongoDB Atlas replica set. Validation errors use 400, unauthenticated requests 401, inaccessible records 404, and stock/duplicate/return conflicts 409. Oversized JSON requests return 413.

## Image hosting

Authenticated clients upload JPEG, PNG, or WebP image data to `POST /api/uploads/image`. The backend forwards it to ImgBB and returns the hosted image URL. Set `IMGBB_API_KEY` in the server's private local `.env` or Render environment; the key is never sent to client code. The endpoint returns an explicit error when the provider is not configured or rejects an upload.

## Render deployment

The backend listens on `process.env.PORT` and exposes `GET /health`. It has no provider-specific manifest; configure the existing service in the Render dashboard.

1. Create or link the Vercel frontend project first and note its stable production origin. Follow the client [Vercel deployment guide](https://github.com/saifulsagor2/booknook-client#vercel-deployment); you can deploy the frontend after the backend is ready.
2. Create the Atlas cluster, database user, and network access entry as described in [MongoDB Atlas configuration](#mongodb-atlas-configuration).
3. In Render, choose **New → Web Service**, connect the `booknook-server` repository, select its production branch (`main`), and use the repository root.
4. Choose the Node runtime with Node.js 20.19 or newer. Set **Build Command** to `npm ci`, **Start Command** to `npm start`, and **Health Check Path** to `/health`. The committed `package-lock.json` supports `npm ci`. Render supplies `PORT`; do not set a fixed port.
5. Add the required variables from the table above in **Environment**. Set `CLIENT_URL` and `BETTER_AUTH_URL` to the exact stable Vercel frontend origin, such as `https://<your-project>.vercel.app` (no path or trailing slash). Set the Atlas URI and database name. Add Google variables only if enabling Google sign-in.
6. Save and deploy. Review Render's deployment logs for successful database connection and the listening message; never paste secret values into logs or support messages.
7. Open `https://<your-service>.onrender.com/health` and confirm HTTP 200. Then set `NEXT_PUBLIC_API_URL` in Vercel and deploy the frontend.

The browser calls the frontend's same-origin `/api/*` paths; Vercel rewrites those paths to Render. Consequently, `CLIENT_URL` (CORS/trusted origin), `BETTER_AUTH_URL` (Better Auth base URL/JWT issuer), and the Google OAuth callback all use the public frontend origin, not the Render origin.

## Google OAuth (optional)

Google OAuth is configured by the Next.js BetterAuth server. It is enabled only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set in the Next.js private environment. No credentials are included in the repository.

1. In Google Cloud Console, configure the OAuth consent screen and create an **OAuth client ID → Web application**.
2. Under **Authorized redirect URIs**, add the exact production callback:

   ```text
   https://<your-stable-vercel-origin>/api/auth/callback/google
   ```

   This must match `BETTER_AUTH_URL` plus `/api/auth/callback/google`. For local development, add `http://localhost:3000/api/auth/callback/google` as a separate URI if needed.
3. Configure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` together in Vercel's private Next.js environment settings. Never put either value in browser variables or Git.
4. With an External audience in Testing mode, Google generally limits sign-in to listed test users. This app uses Better Auth's default `openid`, `email`, and `profile` scopes; Google's Sign in with Google exception means an account does not need to be listed as a test user when only these scopes are requested. Add the examiner as a test user if you add other scopes, or publish the app to allow general access. Production branding or sensitive/restricted scopes may require verification. Complete a real sign-in to verify the redirect and session.

See the [official Better Auth Google provider guide](https://www.better-auth.com/docs/authentication/google). Email/password remains available when Google OAuth is not configured.

## Authentication and JWT configuration

The BetterAuth server runs in the Next.js App Router and uses the existing MongoDB database through `mongodbAdapter`. Browser sessions are stored through the same-origin `/api/auth/*` route, while the frontend requests a JWT with the BetterAuth JWT client plugin. The Express backend verifies that JWT through the Next.js BetterAuth JWKS endpoint and checks the configured issuer and `booknook-api` audience. Tokens expire after 15 minutes. BetterAuth secrets belong in Next.js private environment settings; Express does not need or store `BETTER_AUTH_SECRET`.

## Production smoke-test checklist

Run against the deployed services with a disposable/staging database and test users. These are instructions, not claims that production verification has passed.

- [ ] Confirm the API root and `GET /health` return HTTP 200.
- [ ] Confirm the frontend origin can make requests through Vercel's `/api/*` rewrite; a CORS preflight from the configured origin is allowed, and an unrelated origin is not granted credentialed access.
- [ ] Confirm an unauthenticated `GET /api/books` returns 401.
- [ ] Register account A, log in, reload a protected page to confirm the session persists, then log out and confirm protected access is denied.
- [ ] Create a book as account A; list it, view its details, edit it, and delete it when it has no active loans.
- [ ] As account B, verify account A's private book cannot be viewed or changed; verify shared-book access follows its sharing setting and ownership is never taken from client input.
- [ ] Share an available book as account A, borrow it as account B, and verify available copies decrease and the loan appears in My Borrows.
- [ ] Verify a second active borrow by the same user is rejected, a zero-stock book cannot be borrowed, and a book owner cannot borrow their own book.
- [ ] Return the loan; verify available copies increase once and the returned loan remains in history. Verify a repeated return is rejected.
- [ ] Confirm My Books and My Borrows show the expected records and dates.
- [ ] If Google OAuth is enabled, complete Google sign-in and verify the callback returns to the stable frontend origin.
- [ ] Check the browser console and network panel for failed requests, CORS errors, or authentication errors.

## Local production and tests

```sh
npm ci
npm test
npm start
```

For frontend checks, see the client [README](https://github.com/saifulsagor2/booknook-client#quality-checks-and-production). A live database is not needed for the backend automated tests; those tests use test doubles and do not replace the deployed MongoDB transaction smoke test.

## Scripts

- `npm run dev` — start with Node.js watch mode
- `npm start` — start the API
- `npm test` — run the backend tests
