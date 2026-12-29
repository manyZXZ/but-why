/** What a test of speed allows. The machines of GitHub are slower than the computer of a developer, and they share it with others. */
export const allowed = (ms) => process.env.CI ? 3 * ms : ms;
