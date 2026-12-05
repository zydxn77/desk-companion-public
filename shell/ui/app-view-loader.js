// 按 VIEW 注入拆分出来的渲染脚本（CSP 禁 inline，所以用外部脚本做同步 document.write）。
// 必须排在 app.js 之后：app.js 先立好共享状态与兜底函数，视图脚本再用同名 function 覆盖。
(function loadViewScript() {
  var view = new URLSearchParams(location.search).get('view') || 'main';
  var files = {
    main: 'app-main.js',
    memory: 'app-memory.js',
    ledger: 'app-ledger.js',
    history: 'app-history.js',
    editor: 'app-editor.js',
  };
  var file = files[view];
  if (!file) return;
  document.write('<script src="' + file + '"><\/script>');
})();
