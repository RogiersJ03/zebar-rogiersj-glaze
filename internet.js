import { createSignal } from 'solid-js';
import { onHelperMessage } from './helper.js';

// Whether there is internet: `online`, `intercepted`, `offline`, or null when that
// isn't known.
const [internet, setInternet] = createSignal(null);
export { internet };

onHelperMessage(message => {
  if (message.type === 'internet') setInternet(message.status);
  else if (message.type === 'stopped') setInternet(null);
});
