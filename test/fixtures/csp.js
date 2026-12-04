window.cspGlobal = 'page-secret'
document.getElementById('b').onclick = () => (document.getElementById('out').textContent = 'guarded clicked')
