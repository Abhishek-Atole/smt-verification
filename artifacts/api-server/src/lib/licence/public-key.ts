/**
 * The licence-signing public key, compiled into the app.
 *
 * The app holds ONLY this public half: it can verify a `.lic` file but cannot mint one. The private
 * key lives on the vendor machine at `~/.smtverification/signing.key` and is never committed or
 * shipped. That asymmetry is the whole protection — copying the app, deleting a DB row, or editing
 * the admin portal cannot produce a valid signature.
 *
 * Generated 2026-10-19 with scripts/generate-licence-key.mjs (EC P-256). Replacing this key
 * invalidates every licence already issued, so rotate deliberately.
 */
export const LICENCE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEEwZr9UUwim6sXXPAzhAASYeNDolR
0aD2+qAsl6RAZPZj/UlPv0RQd8hRZjBy6l6hESj3Umpi2vUm4hmCiwa9rA==
-----END PUBLIC KEY-----`;
