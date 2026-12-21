/**
 * Worker processes the tests spawn (test/helpers/stack.ts, e2e.enrollment, build.smoke) refuse to start without a
 * profile guard (src/worker/profile_guard.ts). Unless a run provides a real, root-provisioned DREIDAS_LOCK_ROOT, those
 * workers get the explicit development guard through the environment they inherit. Tests of the guard itself pass their
 * own environment and are unaffected.
 */
if (!process.env['DREIDAS_LOCK_ROOT'] && process.env['META_LISTER_UNSAFE_NO_PROFILE_LOCKS'] === undefined) {
  process.env['META_LISTER_UNSAFE_NO_PROFILE_LOCKS'] = '1';
}
