// Behaviour for /offline.html. External because the CSP allows no inline script.
window.addEventListener('online', function () {
  var hint = document.getElementById('hint');
  if (hint) hint.textContent = 'Connection restored — reloading…';
  window.location.reload();
});

var retry = document.getElementById('retry');
if (retry) {
  retry.addEventListener('click', function (e) {
    e.preventDefault();
    window.location.reload();
  });
}
