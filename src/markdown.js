import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js/lib/common'
import 'highlight.js/styles/github-dark.css'

/* ---------- Markdown 渲染（markdown-it + highlight.js） ---------- */
export const md = MarkdownIt({
  html: false,        // 不解析原始 HTML，模型输出里的 <script> 之类一律当文本
  linkify: true,
  breaks: true,
  highlight: function (str, lang) {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return '<pre class="hljs"><code>' +
          hljs.highlight(str, { language: lang, ignoreIllegals: true }).value + '</code></pre>'
      } catch (e) { /* 落到下面 */ }
    }
    return '<pre class="hljs"><code>' + md.utils.escapeHtml(str) + '</code></pre>'
  }
})

// 外链新窗口打开
md.renderer.rules.link_open = (function (orig) {
  return function (tokens, idx, opts, env, self) {
    tokens[idx].attrSet('target', '_blank')
    tokens[idx].attrSet('rel', 'noopener noreferrer')
    return orig(tokens, idx, opts, env, self)
  }
})(md.renderer.rules.link_open || function (t, i, o, e, s) { return s.renderToken(t, i, o) })

export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// 流式输出时补全没闭合的代码块，避免整段乱跳
export function balanceMd(s) {
  const fences = (s.match(/^[ \t]*```/gm) || []).length
  return fences % 2 === 1 ? s + '\n```' : s
}

// 光标只能塞进能容纳行内内容的块，塞进 table/ul/pre 会产生非法 DOM 把布局搞坏
const INLINE_HOSTS = /^(P|LI|H1|H2|H3|H4|H5|H6|DIV|TD|TH|BLOCKQUOTE|PRE)$/

export function attachCursor(el) {
  const host = el.lastElementChild
  const c = document.createElement('span')
  c.className = 'cursor'
  if (!host || !INLINE_HOSTS.test(host.nodeName) || host.nodeName === 'PRE') {
    el.appendChild(c)
    return
  }
  host.appendChild(c)
}

function sameNode(a, b) {
  if (a.nodeType !== b.nodeType) return false
  if (a.nodeType !== 1) return a.textContent === b.textContent
  return a.outerHTML === b.outerHTML
}

// 增量替换：块结构没变时只替换内容变化的节点，避免整段重建
export function patchInto(el, html) {
  const tmp = document.createElement('div')
  tmp.innerHTML = html
  const next = Array.from(tmp.childNodes)
  const cur = Array.from(el.childNodes)

  let sameShape = next.length === cur.length
  if (sameShape) {
    for (let i = 0; i < next.length; i++) {
      if (next[i].nodeType !== cur[i].nodeType ||
          (next[i].nodeType === 1 && next[i].nodeName !== cur[i].nodeName)) {
        sameShape = false
        break
      }
    }
  }
  if (!sameShape) {
    el.replaceChildren.apply(el, next)
    return
  }
  for (let i = 0; i < next.length; i++) {
    if (!sameNode(next[i], cur[i])) cur[i].replaceWith(next[i])
  }
}

export function render(el, txt) {
  el.innerHTML = md.render(balanceMd(txt || ''))
  if (el.classList.contains('streaming')) attachCursor(el)
}

// 给沙箱里的文件预览用：返回高亮后的 HTML
export function highlightHtml(text, lang) {
  if (lang && hljs.getLanguage(lang)) {
    try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value } catch (e) { /* 落到下面 */ }
  }
  return esc(text)
}

// 节流 + 增量：流式期间最多 90ms 刷一次，且只改动变化的那一块
let renderTimer = 0
let renderQueue = null

export function renderStream(el, txt) {
  renderQueue = [el, txt]
  if (renderTimer) return
  renderTimer = setTimeout(function () {
    renderTimer = 0
    if (!renderQueue) return
    const [node, text] = renderQueue
    renderQueue = null
    patchInto(node, md.render(balanceMd(text || '')))
    if (node.classList.contains('streaming')) attachCursor(node)
  }, 90)
}

// 这个模块是纯函数，改了可以直接热替换，不用刷新整页
if (import.meta.hot) {
  import.meta.hot.accept()
}
