// Words for the message box that is on the screen (F74/F75), from Ideas and the
// setup pill. The box takes them; nothing is sent until the person presses send.

export const PUT_IN_BOX_EVENT = 'fs:put-in-box';

// Home has a box of its own beside the docked agent's. Its box is the one in use,
// unless a phone shows the agent's tab and so hides the screen (AppFrame).
export function screenBox(): Element | null {
  return document.querySelector('#fs-panel-screen:not([hidden]) [data-component="composer"]');
}

export function putInBox(words: string): void {
  const offer = new CustomEvent(PUT_IN_BOX_EVENT, { detail: words, cancelable: true });
  // A box that takes the words cancels the event, and dispatchEvent then answers false.
  if (window.dispatchEvent(offer)) throw new Error('No message box is on this screen.');
}
