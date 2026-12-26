// Browsers slow the timers of a page in the background down to one a minute. Those of a worker go on.
onmessage = ({ data }) => setInterval(() => postMessage(''), data)
