/**
 * Puts the keyboard on the first field that needs putting right. Without it,
 * somebody on a phone presses the button and sees nothing happen, because the
 * field that complains is above the screen.
 */
export function toFirstProblem(form: HTMLFormElement) {
  // By the next frame the fields that were just checked say what is wrong with them.
  requestAnimationFrame(() => form.querySelector<HTMLElement>("[aria-invalid]")?.focus());
}
