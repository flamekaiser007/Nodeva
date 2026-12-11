// Direction 1's remaining named gap in docs/security-model.md: "docker run
// pulls whatever image reference the user supplies. A malicious image is
// itself a payload, independent of anything the sandbox does at runtime."
// This closes it with the policy decision the doc explicitly left open:
// restrict submittable images to a configured allowlist of repositories,
// checked before a job is ever accepted, let alone reaches a worker's
// `docker run`.
//
// Scope of what this does and does not solve, stated up front rather than
// discovered later:
//   - It stops a user from submitting a wholly arbitrary,
//     attacker-controlled image (some throwaway account's malicious repo)
//     -- the direct version of the attack the security doc names.
//   - Tags are mutable. Set REQUIRE_IMAGE_DIGESTS=true to require immutable
//     SHA-256 references, including for images used by job templates.

const DEFAULT_ALLOWED_REPOS = [
  'alpine', 'ubuntu', 'debian', 'python', 'node', 'golang',
  'pytorch/pytorch', 'tensorflow/tensorflow', 'nvidia/cuda',
  // Images offered by the built-in FFmpeg and Blender job templates.
  'jrottenberg/ffmpeg', 'nytimes/blender',
];

function allowedRepos() {
  // ALLOWED_IMAGE_REPOS lets an operator widen or narrow the list without a
  // code change -- read fresh on every call (not cached at module load) so
  // a test can override it via process.env without needing to reimport.
  const fromEnv = process.env.ALLOWED_IMAGE_REPOS;
  if (!fromEnv) return DEFAULT_ALLOWED_REPOS;
  return fromEnv.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Splits an image reference into its repository and tag/digest --
 * enough for the reference shapes this platform expects (Docker Hub
 * official images and one level of namespace like `pytorch/pytorch`), not
 * a full OCI reference parser (no private registry host:port support). */
export function parseImageRef(image) {
  if (typeof image !== 'string' || image.length === 0) return null;
  const atIndex = image.indexOf('@');
  if (atIndex !== -1) {
    return { repo: image.slice(0, atIndex), ref: image.slice(atIndex + 1), pinned: true };
  }
  const lastColon = image.lastIndexOf(':');
  const lastSlash = image.lastIndexOf('/');
  // A colon before the last '/' is a registry port (host:port/repo), not a
  // tag separator; only a colon AFTER the last '/' actually separates a tag.
  if (lastColon > lastSlash) {
    return { repo: image.slice(0, lastColon), ref: image.slice(lastColon + 1), pinned: false };
  }
  return { repo: image, ref: 'latest', pinned: false };
}

/** Whether `image` is submittable under the configured allowlist. Returns
 * { allowed, reason } rather than a bare boolean so the caller can surface
 * a useful error instead of an unexplained 400. */
export function checkImageAllowed(image) {
  const parsed = parseImageRef(image);
  if (!parsed) return { allowed: false, reason: 'image is required' };
  const repos = allowedRepos();
  if (!repos.includes(parsed.repo)) {
    return {
      allowed: false,
      reason: `image repository '${parsed.repo}' is not on the allowed list (${repos.join(', ')})`,
    };
  }
  if ((parsed.pinned || process.env.REQUIRE_IMAGE_DIGESTS === 'true')
      && (!parsed.pinned || !/^sha256:[a-f0-9]{64}$/.test(parsed.ref))) {
    return { allowed: false, reason: 'Use an image pinned to a valid sha256 digest.' };
  }
  return { allowed: true };
}
