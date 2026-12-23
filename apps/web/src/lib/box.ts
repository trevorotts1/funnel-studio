// Words for the message box that is on the screen (F74/F75), from Ideas and the
// setup pill. The box takes them; nothing is sent until the person presses send.

export const PUT_IN_BOX_EVENT = 'fs:put-in-box';

export function putInBox(words: string): void {
  const offer = new CustomEvent(PUT_IN_BOX_EVENT, { detail: words, cancelable: true });
  // A box that takes the words cancels the event, and dispatchEvent then answers false.
  if (window.dispatchEvent(offer)) throw new Error('No message box is on this screen.');
}
