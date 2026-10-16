/**
 * The ActivationGuard public key, embedded in the app.
 *
 * THIS FILE IS THE ONE PLACE THE APP TRUSTS A KEY FROM. It holds a public key only — the app can
 * verify a key but cannot mint one, which is the entire protection in the ActivationGuard design.
 *
 * REPLACE THIS before shipping. The value below was generated on the developer machine during a
 * smoke test of `tools/keygen/keygen.js`. If it ships as-is, every install is bound to that
 * keypair, and only the matching private key (still at `tools/keygen/private-key.pem`) can issue
 * keys. Either keep and back up that private key, or run `keygen.js init` afresh on a clean machine
 * and paste the new public key here.
 *
 * `PRODUCT` is checked against the key's own `product` field, so keys minted for a different
 * product are refused even if they are otherwise valid.
 */
export const ACTIVATION_PRODUCT = "smt-verification";

export const ACTIVATION_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE9AbDBVK4qrfmvVvZSKPhpIEDBbXo
tD+9SzHtHwbYVJq1Ie+mFXl4KqIlvb5hiQjAPl21eHqSkKe9+Ec9JGMisg==
-----END PUBLIC KEY-----`;
