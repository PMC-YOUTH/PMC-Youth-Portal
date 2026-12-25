/* 手机产生 PDF 档（window.PMC_PDF）
   iPhone「加入主屏幕」的模式不支援打印（按了没反应），所以手机改成：
   把要印的 HTML 画成图片 → 放进 A4 PDF → 用分享选单「存储到文件」或传给别人。
   第三方程序（html2canvas、jsPDF）放在 vendor/，按了才载入，不影响平常开网页的速度。 */
(function () {
  'use strict';
  var loading = null;
  function load(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = src; s.onload = res;
      s.onerror = function () { rej(new Error('载入 PDF 程序失败，请检查网络后再试。')); };
      document.head.appendChild(s);
    });
  }
  function libs() {
    if (!loading) {
      loading = Promise.all([
        window.html2canvas ? 0 : load('vendor/html2canvas-1.4.1.min.js'),
        window.jspdf ? 0 : load('vendor/jspdf-2.5.1.umd.min.js'),
      ]).catch(function (e) { loading = null; throw e; });
    }
    return loading;
  }

  /** 手机 / 平板，或「加入主屏幕」的模式：用 PDF 档代替打印 */
  function usePdfFile() {
    try {
      return !!(window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches || window.matchMedia('(pointer: coarse)').matches);
    } catch (e) { return false; }
  }

  /**
   * o.css / o.body：跟打印视窗一样的内容；o.landscape：横向；o.margin：边界（mm）
   * o.units(doc)：要分开画的区块 [{ el, breakBefore, fit }]；没给就整页一块、缩到一页。
   * 回传 PDF Blob。
   */
  async function render(o) {
    await libs();
    var land = !!o.landscape, pw = land ? 297 : 210, ph = land ? 210 : 297, m = o.margin || 12;
    var cw = pw - 2 * m, chh = ph - 2 * m, pxW = Math.round(cw / 25.4 * 96);
    var fr = document.createElement('iframe');
    fr.setAttribute('aria-hidden', 'true');
    fr.style.cssText = 'position:fixed;left:-20000px;top:0;width:' + pxW + 'px;height:1200px;border:0;visibility:hidden;';
    document.body.appendChild(fr);
    try {
      var d = fr.contentDocument;
      d.open();
      d.write('<!DOCTYPE html><html><head><meta charset="UTF-8"><style>' + (o.css || '') +
        ' html,body{margin:0 !important;padding:0 !important;background:#fff;width:' + pxW + 'px;} .pbar{display:none !important;}</style></head><body><div id="pdfRoot" style="display:flow-root;background:#fff;">' + o.body + '</div></body></html>');
      d.close();
      await new Promise(function (r) { setTimeout(r, 200); });
      if (d.fonts && d.fonts.ready) { try { await d.fonts.ready; } catch (e) {} }
      var units = o.units ? o.units(d) : [{ el: d.getElementById('pdfRoot'), fit: true }];
      var pdf = new window.jspdf.jsPDF({ orientation: land ? 'l' : 'p', unit: 'mm', format: 'a4' });
      var y = 0, used = false;
      for (var i = 0; i < units.length; i++) {
        var u = units[i];
        var box = u.el.getBoundingClientRect();   // iPhone 的 canvas 最多约 1600 万像素，太长的区块降低一点清晰度
        var sc = Math.min(2, Math.sqrt(16000000 / Math.max(1, box.width * box.height)));
        var cv = await window.html2canvas(u.el, { scale: sc, backgroundColor: '#ffffff', logging: false, windowWidth: pxW, useCORS: true });
        if (!cv.width || !cv.height) continue;
        var k = cw / cv.width, h = cv.height * k;
        if (u.fit && h > chh) { k = chh / cv.height; h = chh; }
        var w = cv.width * k;
        if (used && (u.breakBefore || (h <= chh && y + h > chh) || (h > chh && chh - y < 40))) { pdf.addPage(); y = 0; }
        if (y + h <= chh + 0.01) {
          pdf.addImage(cv.toDataURL('image/jpeg', 0.92), 'JPEG', m + (cw - w) / 2, m + y, w, h);
          y += h + 2;
        } else {   // 比一页长：切开放到下一页
          var from = 0;
          while (from < cv.height) {
            var hpx = Math.min(Math.floor((chh - y) / k), cv.height - from);
            var c2 = document.createElement('canvas');
            c2.width = cv.width; c2.height = hpx;
            c2.getContext('2d').drawImage(cv, 0, from, cv.width, hpx, 0, 0, cv.width, hpx);
            pdf.addImage(c2.toDataURL('image/jpeg', 0.92), 'JPEG', m, m + y, w, hpx * k);
            from += hpx; y += hpx * k;
            if (from < cv.height) { pdf.addPage(); y = 0; }
          }
          y += 2;
        }
        used = true;
      }
      return pdf.output('blob');
    } finally {
      fr.remove();
    }
  }

  /** 产生好之后：分享（存储到文件、WhatsApp…）或下载。分享一定要使用者再按一次（iPhone 规定）。 */
  function deliver(blob, name) {
    name = String(name || '报告').replace(/[\\/:*?"<>|]/g, '') + '.pdf';
    var file = null;
    try { file = new File([blob], name, { type: 'application/pdf' }); } catch (e) {}
    var canShare = !!(file && navigator.canShare && navigator.canShare({ files: [file] }));
    var url = URL.createObjectURL(blob);
    var old = document.getElementById('pmcPdfReady'); if (old) old.remove();
    var ov = document.createElement('div');
    ov.id = 'pmcPdfReady';
    ov.style.cssText = 'position:fixed;inset:0;z-index:3000;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;';
    ov.innerHTML = '<div style="background:#fff;border-radius:16px;padding:20px;max-width:360px;width:100%;font-family:inherit;box-shadow:0 10px 30px rgba(0,0,0,.25);">' +
      '<div style="font-weight:700;font-size:16px;margin-bottom:6px;">PDF 已产生</div>' +
      '<div style="font-size:13px;color:#5F6B64;line-height:1.7;margin-bottom:14px;word-break:break-all;"></div>' +
      '<div style="display:flex;flex-direction:column;gap:8px;">' +
      (canShare ? '<button type="button" class="btn btn-primary" data-act="share">分享 / 存储 PDF</button>' : '') +
      '<a class="btn ' + (canShare ? 'btn-secondary' : 'btn-primary') + '" data-act="dl" style="text-align:center;">下载 PDF</a>' +
      '<button type="button" class="btn btn-secondary" data-act="close">关闭</button></div></div>';
    ov.querySelector('div > div:nth-child(2)').textContent = name + (canShare ? '　按「分享 / 存储 PDF」，再选「存储到文件」或传给别人。' : '');
    var a = ov.querySelector('[data-act="dl"]'); a.href = url; a.download = name;
    var close = function () { ov.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 60000); };
    ov.querySelector('[data-act="close"]').onclick = close;
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    var sh = ov.querySelector('[data-act="share"]');
    if (sh) sh.onclick = function () {
      navigator.share({ files: [file], title: name.replace(/\.pdf$/, '') }).then(close).catch(function (e) {
        if (e && e.name !== 'AbortError' && window.toast) window.toast('分享失败：' + e.message, true);
      });
    };
    document.body.appendChild(ov);
    return ov;
  }

  /** 一步完成：产生 + 显示「分享 / 下载」视窗 */
  async function exportPdf(o) {
    var blob = await render(o);
    deliver(blob, o.title);
    return blob;
  }

  window.PMC_PDF = { usePdfFile: usePdfFile, render: render, deliver: deliver, exportPdf: exportPdf };
})();
