// 拼多多商品上架全流程自动化（嘉裕店 CDP 9232）— 幂等续填版
// 用法：node publish.js [config.json] [port]
// 幂等：每步检测已填状态，已填跳过；草稿已存在则跳过类目选择直接续填。
const http = require('http');
const fs = require('fs');

const PORT = process.argv[3] || process.env.PDD_PORT || '9232';
const CONFIG = process.argv[2] || 'config.json';
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const LOGFILE = CONFIG.replace(/\.json$/, '.publish.log');

const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(){
  const msg = Array.prototype.join.call(arguments, ' ');
  const line = '[' + new Date().toTimeString().slice(0,8) + '] ' + msg;
  process.stdout.write(line + '\n');
  try { fs.appendFileSync(LOGFILE, line + '\n', 'utf8'); } catch(e) {}
}
function get(u){return new Promise((res,rej)=>{
  const req=http.get(u,r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>{try{res(JSON.parse(d))}catch(e){res(d)}})});
  req.on('error',rej);
  req.setTimeout(5000,()=>{ req.destroy(); rej(new Error('HTTP超时:'+u)); });
})}

async function conn(wsUrl){
  const ws=new WebSocket(wsUrl);let id=0;const p=new Map();
  const send=(m,pa)=>new Promise((res,rej)=>{
    const mid=++id;p.set(mid,{res,rej});
    const to=setTimeout(()=>{ if(p.has(mid)){ p.delete(mid); rej(new Error('CDP超时:'+m)); } }, 60000);
    ws.send(JSON.stringify({id:mid,method:m,params:pa}));
  });
  ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);if(m.id&&p.has(m.id)){const q=p.get(m.id);p.delete(m.id);m.error?q.rej(new Error(m.error.message)):q.res(m.result)}});
  await new Promise((res,rej)=>{const to=setTimeout(()=>rej(new Error('timeout')),8000);ws.addEventListener('open',()=>{clearTimeout(to);res()})});
  return {ws,send};
}
async function ev(c,expr){const r=await c.send('Runtime.evaluate',{expression:expr,returnByValue:true});return r&&r.result?r.result.value:undefined;}

// 真实鼠标点击（isTrusted:true + 移动轨迹）：某些按钮（如「下一步」）检测鼠标轨迹，
// 直接瞬移到按钮中心点击会被识别为自动化。必须模拟「移到按钮外→移到按钮上(hover)→点击」的轨迹。
// 窗口需可见（非最小化），否则事件被丢弃。
async function cdpClickByText(c, text){
  const pre=await ev(c,`(()=>{const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').trim().replace(/\\s+/g,' ').includes(${JSON.stringify(text)}));if(!b)return 'no btn';b.scrollIntoView({block:'center'});return 'ok'})()`);
  if(pre!=='ok')return pre;
  await sleep(500);
  const pos=await ev(c,`(()=>{const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').trim().replace(/\\s+/g,' ').includes(${JSON.stringify(text)}));if(!b)return null;const r=b.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  if(!pos||!pos.x||!pos.y)return 'no pos';
  // 模拟真实轨迹：先移到按钮外，再移到按钮上（触发 hover），停留后点击
  await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:pos.x-60,y:pos.y});
  await sleep(200);
  await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:pos.x,y:pos.y});
  await sleep(400);
  await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:pos.x,y:pos.y,button:'left',clickCount:1});
  await sleep(150);
  await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:pos.x,y:pos.y,button:'left',clickCount:1});
  return 'clicked';
}

async function getPage(pattern){
  const tabs=await get(`http://127.0.0.1:${PORT}/json`);
  const pages = tabs.filter(t=>t.type==='page');
  return pages.find(t=>pattern.test(t.url||''))||null;
}

async function fillByType(c, selector, text){
  // native setter 直接设 value + 触发 input/change 事件（React 受控输入）。
  // 不用 Input.insertText：它追加到残留内容后（task_479 教训：旗舰店 goods/category 页有残留标题草稿，
  // insertText 追加 → 标题拼接超 60 字符 → 「下一步」被静默拦截；Ctrl+A 全选对该 input 也无效）。
  const r=await ev(c,`(()=>{
    const inp=document.querySelector(${JSON.stringify(selector)});
    if(!inp)return 'no';
    inp.scrollIntoView({block:'center'});
    inp.click();inp.focus();
    const proto=inp.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
    const setter=Object.getOwnPropertyDescriptor(proto,'value').set;
    setter.call(inp,${JSON.stringify(text)});
    inp.dispatchEvent(new Event('input',{bubbles:true}));
    inp.dispatchEvent(new Event('change',{bubbles:true}));
    return inp.value===${JSON.stringify(text)}?'ok':'mismatch:'+inp.value.slice(0,20);
  })()`);
  return r;
}

(async()=>{
  log('启动，端口=' + PORT + '，config=' + CONFIG);

  // ===== 连接：总是新建干净 tab（关闭残留发布页，避免误复用上一个商品的脏草稿导致规格错乱） =====
  // 注意：连续上架多个商品时，上一个商品的发布页(goods_add/index)还开着，续填会误复用导致规格类型错乱。
  let c = null;
  // 清理残留发布页：导航走所有 goods_add/index + goods/category（#2911 教训：goods/category 残留 tab 上
  // 还留着上一轮上传的主图(9 个 imageBox)，getPage 复用后主图验证 fallback 误判「9张」+ predictCate 异常→下一步不跳转）
  try{
    const _stale = await get(`http://127.0.0.1:${PORT}/json`);
    for(const _sp of (_stale||[]).filter(t=>t.type==='page' && /goods_add\/index|goods\/category/.test(t.url||''))){
      try{ const _sc=await conn(_sp.webSocketDebuggerUrl); await _sc.send('Page.navigate',{url:'about:blank'}); _sc.ws.close(); log('已清理残留发布页 tab'); }catch(e){}
    }
  }catch(e){}
  let pubPage = null;  // 强制新建，不续填
  if(pubPage){
    // 发布页已存在 → 续填模式
    try{
      c=await conn(pubPage.webSocketDebuggerUrl);
      await Promise.race([
        c.send('Page.enable',{}),
        sleep(5000).then(()=>{ throw new Error('发布页无响应'); }),
      ]);
      await c.send('Runtime.enable',{});
      await c.send('DOM.enable',{});
      log('♻️ 续填模式：复用现有发布页 ' + pubPage.url.slice(0,100));
    }catch(e){
      log('⚠️ 发布页复用失败(' + e.message + ')，改为从零新建');
      pubPage=null; c=null;
    }
  }

  if(!c){
    // 新建干净 tab（避免复用被残留进程卡死的 tab）
    let g=await getPage(/mms\.pinduoduo\.com/);
    if(g){
      try{
        c=await conn(g.webSocketDebuggerUrl);
        await Promise.race([c.send('Page.enable',{}), sleep(5000).then(()=>{throw new Error('复用页无响应')})]);
        await c.send('Runtime.enable',{}); await c.send('DOM.enable',{});
      }catch(e){ g=null; }
    }
    if(!g){
      const ver=await get(`http://127.0.0.1:${PORT}/json/version`);
      const bc=await conn(ver.webSocketDebuggerUrl);
      const nt=await bc.send('Target.createTarget',{url:'about:blank'});
      const tid=nt.targetId; bc.ws.close();
      await sleep(1000);
      const tabs=await get(`http://127.0.0.1:${PORT}/json`);
      const ng=tabs.find(t=>t.id===tid)||tabs.find(t=>t.type==='page'&&/blank/.test(t.url||''));
      if(!ng){ log('❌ 新建 tab 失败'); process.exit(1); }
      c=await conn(ng.webSocketDebuggerUrl);
      await c.send('Page.enable',{}); await c.send('Runtime.enable',{}); await c.send('DOM.enable',{});
    }
    log('已连接干净 tab，从零开始');
  }

  // ===== 确保窗口可见（窗口最小化/隐藏时 dispatchMouseEvent 事件被丢弃，运费模板/下一步等真实点击失效）=====
  // task_467 教训：闲时来 Edge 即使 -WindowStyle Normal 启动仍可能 hidden，需主动 maximized 恢复。
  try{
    const _ver=await get(`http://127.0.0.1:${PORT}/json/version`);
    const _bc=await conn(_ver.webSocketDebuggerUrl);
    const _tgts=await _bc.send('Target.getTargets');
    const _page=(_tgts.targetInfos||[]).find(t=>t.type==='page');
    if(_page){
      const _win=await _bc.send('Browser.getWindowForTarget',{targetId:_page.targetId});
      if(_win && _win.windowId){
        await _bc.send('Browser.setWindowBounds',{windowId:_win.windowId, bounds:{windowState:'maximized'}});
      }
    }
    _bc.ws.close();
    await sleep(1500);
  }catch(e){ log('  窗口恢复异常:', e.message); }

  // ===== 导航发布页 + 检测店铺类型（旗舰店 vs 普通店）=====
  // 旗舰店(欧世艺等)：/goods/category 直接是「发布新商品」页，先填主图+标题 → 点「手动选择商品分类」弹窗选类目 → 选品牌 → 下一步
  // 普通店(闲时来等)：/goods/category 是类目选择页，先搜索选类目 → 点「确认发布该类商品」→ 跳转发布页再填主图标题
  await c.send('Page.navigate',{url:'https://mms.pinduoduo.com/goods/category'});
  await sleep(6000);
  // 店铺类型检测带重试：旗舰店发布页加载慢，「下一步」按钮可能延迟渲染，6s 后检测不到会误判普通店
  // (task_234 教训：9228 旗舰店发布页加载慢，isFlagship 误判普通店→走普通店流程→类目匹配失败)
  let isFlagship = false;
  for(let _t=0; _t<6; _t++){
    const _type = await ev(c, `(()=>{
      const confirm=[...document.querySelectorAll('button')].find(b=>(b.textContent||'').trim()==='确认发布该类商品');
      const next=[...document.querySelectorAll('button')].find(b=>(b.textContent||'').trim().replace(/\s+/g,' ').includes('下一步'));
      if(confirm) return 'normal';
      if(next) return 'flagship';
      return 'loading';
    })()`);
    if(_type==='normal'){ isFlagship=false; break; }
    if(_type==='flagship'){ isFlagship=true; break; }
    await sleep(2000);
  }
  log('店铺类型:', isFlagship ? '旗舰店(先主图标题→弹窗选类目→品牌→下一步)' : '普通店(先选类目)');

  // 通用：搜索框选类目（普通店页面 / 旗舰店弹窗 共用，搜索框 placeholder 一致）
  async function searchAndSelectCategory(){
    const _parts=(cfg.categoryPath||'').split(' > ');
    // 搜索词只用精确词（categoryKeyword/最后一级），不用宽泛的第二级
    // （task_539/540 教训：搜宽泛的「餐具」会匹配错到「便携/折叠餐具」；task_576 教训：二级「室内/室外清洁用具」会错误命中「抹布」）
    const _kwCands=[cfg.categoryKeyword,_parts[_parts.length-1]].filter((v,i,a)=>v&&v.length>=1&&a.indexOf(v)===i);
    let sel='no category';
    let learnedCat='';  // 选中的真实类目文本
    let learnedKw='';   // 实际命中的搜索词
    for(let _attempt=0;_attempt<_kwCands.length&&sel!=='ok';_attempt++){
      const _kw=_kwCands[_attempt];
      // 类目搜索框需真实键盘输入（Input.insertText）+ Enter 才触发搜索
      // （task_539：native setter 填值 React 不识别 → 搜索不触发 → 结果空 → 匹配失败）
      const _focus=await ev(c,`(()=>{const inp=document.querySelector('input[placeholder*="分类"]');if(!inp)return 'no';inp.scrollIntoView({block:'center'});inp.click();inp.focus();window.__specInp=inp;return 'ok'})()`);
      if(_focus==='ok'){
        await sleep(300);
        // Ctrl+A 全选清空残留，再真实键盘输入覆盖（连续搜多词时避免旧词残留）
        await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17});
        await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
        await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
        await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17});
        await c.send('Input.insertText',{text:_kw});
        await sleep(500);
        await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
        await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      }
      await sleep(4000);
      const r=await ev(c,`(()=>{
        // 全角→半角归一化：拼多多类目页用全角 ＞／，config 用半角 >/，不归一化精确匹配永远失败（task_539）
        const _norm=s=>String(s||'').replace(/[＞﹥]/g,'>').replace(/／/g,'/').replace(/\\s+/g,' ').trim();
        const want=_norm(${JSON.stringify(cfg.categoryPath)});
        const parts=want.split(' > ');
        const lastWord=parts[parts.length-1]||'';
        const kw=_norm(${JSON.stringify(cfg.categoryKeyword)});
        let cands=[...document.querySelectorAll('.choose-category,[class*="searchItem"]')];
        // 兜底：原选择器找不到（拼多多改版 class 变了），遍历可见叶子，按文本含关键词过滤
        if(!cands.length){
          cands=[...document.querySelectorAll('*')].filter(e=>{
            if(e.children.length!==0) return false;
            const r=e.getBoundingClientRect();
            if(r.width<1||r.height<1) return false;
            const t=_norm(e.textContent||'');
            return t.length>=2&&t.length<=80&&(t.includes(lastWord)||t.includes(kw));
          });
        }
        const norm=e=>_norm(e.textContent||'');
        let el=cands.find(e=>norm(e)===want);
        // 只用最后一级（最具体品类词）兜底，不用二级类目兜底（task_576 教训：二级「室内/室外清洁用具」会错误命中「抹布」）
        if(!el&&lastWord)el=cands.find(e=>{const lp=norm(e).split(' > ').pop();return lp===lastWord||lp.includes(lastWord);});
        if(!el&&lastWord)el=cands.find(e=>norm(e).includes(lastWord));
        if(!el&&kw)el=cands.find(e=>norm(e).includes(kw));
        if(el){el.scrollIntoView({block:'center'});el.click();return norm(el);}
        return '';
      })()`);
      if(r){ sel='ok'; learnedKw=_kw; learnedCat=r; }
      else log('  类目匹配失败(搜索词='+_kw+')，换词重试…');
    }
    // 选中真实类目后，把「关键词→真实类目」写回文件，供后端自动固化（下次同类商品直接命中）
    if(sel==='ok' && learnedCat){
      // keyword 用选中类目的最后一级（三级类目名，最具体最干净），保证「关键词→类目」自洽
      // 避免用 AI 的 categoryKeyword（可能和实际选中类目不一致，导致学出「南瓜灯→气球」这种错映射）
      let lastLevel=(learnedCat.split(' > ').pop()||'').trim();
      if(lastLevel.includes('/')) lastLevel=lastLevel.split('/')[0].trim();  // "仿真花/假花"→"仿真花"
      if(lastLevel && lastLevel.length>=2){
        const learned={keyword:lastLevel, category_path:learnedCat, matched_kw:learnedKw};
        try{
          fs.writeFileSync(CONFIG.replace(/\.json$/, '.category_learn.json'), JSON.stringify(learned), 'utf8');
          log('  类目学习记录:', learned.keyword, '→', learned.category_path);
        }catch(e){ log('  类目学习写文件失败:', e.message); }
      } else {
        log('  类目学习跳过(最后一级非干净品类词):', learnedCat);
      }
    }
    return sel;
  }

  if(isFlagship){
    // ===== 旗舰店：先填主图+标题 =====
    log('[2/8] 上传主图', cfg.images.length, '张');
    // task_484 教训：导航后页面 React 上传组件未就绪时 setFileInputFiles 会静默失败（imageBox 仍为 0），
    // 导致 predictCate 无图片不触发推荐分类 → 点「下一步」被拦截。改为每轮重新获取 file input + 验证 imageBox 数量 + 重试。
    let _imgUp=false;
    for(let _ui=0; _ui<4 && !_imgUp; _ui++){
      try{
        // 先 hover 展开上传菜单（file input 藏在 goodsCarousel_btns display:none 里，不展开 React 静默丢弃上传）
        const _hp=await ev(c, `(()=>{const e=document.querySelector('[class*="goodsCarousel_originEnter"],[class*="goodsCarousel_uploadImgEnter"]');if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
        if(_hp && _hp.x){ await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_hp.x,y:_hp.y}); await sleep(1000); }
        const docF=await c.send('DOM.getDocument',{depth:3});
        let qimgF=null;
        // 2026-10 改版：主图 file input 从 uploadImgEnter 迁到 MaterialModalButton（uploadImgEnter 现被视频上传占用）。
        // 2026-11 改版：再迁到 MmsUiUploadPicVideoButton（accept=image 的 input，父容器 goodsCarousel_btns）。
        // 多 selector 兜底自愈：先试最新 MmsUiUploadPicVideoButton，找不到再试旧版。
        for(const _sel of ['[class*="MmsUiUploadPicVideoButton"] input[type="file"][accept*="image"]','[class*="MaterialModalButton"] input[type="file"][accept*="image"]','[class*="uploadImgEnter"] input[type="file"][accept*="image"]']){
          const _q=await c.send('DOM.querySelector',{nodeId:docF.root.nodeId,selector:_sel});
          if(_q && _q.nodeId){ qimgF=_q; break; }
        }
        if(qimgF && qimgF.nodeId){
          await c.send('DOM.setFileInputFiles',{nodeId:qimgF.nodeId,files:cfg.images.slice(0,10)});
          await sleep(8000);
          // 2026-10 改版：上传后缩略图不再用 img/bg 渲染，改用 goodsCarousel_selected 的 (N/M) 文字计数。
          // 旧「数 img/bg」方式永久返回 0 会误判主图为空。改为读 uploadImgEnter 容器内 (N/M) 文字。
          const _imgCnt=await ev(c, `(()=>{
            const sel=document.querySelector('[class*="goodsCarousel_selected"]');
            if(sel){const t=(sel.innerText||sel.textContent||'').trim();const a=t.indexOf('(');const s=t.indexOf('/');const b=t.indexOf(')');if(a>=0&&s>a&&b>s){const n=parseInt(t.slice(a+1,s));if(!isNaN(n)&&n>0)return n;}}
            let n=0;
            const mms=[...document.querySelectorAll('[class*="MaterialModalButton"]')];
            mms.forEach(function(mm){if(!mm.querySelectorAll)return;[...mm.querySelectorAll('[class*="imageBox"]')].forEach(function(x){const st=x.getAttribute?x.getAttribute('style')||'':'';if(st.indexOf('background-image')>=0)n++;});});
            return n;
          })()`);
          if(_imgCnt && _imgCnt>0){ _imgUp=true; log('  上传完成', _imgCnt, '张'); }
          else if(_ui<3){ log('  ⚠️ 图片未生效(0张)，重试上传…'); }
          else { log('  ❌ 图片上传失败(仍0张)'); }
        } else {
          log('  ⚠️ 未找到主图 file input，重试…');
          await sleep(3000);
        }
      }catch(e){ log('  上传异常:', e.message); await sleep(3000); }
    }
    if(!_imgUp){ log('  ⚠️ 图片上传未成功，继续尝试填标题（predictCate 可能受限）'); }
    log('[3/8] 填标题');
    await fillByType(c, 'input[placeholder*="商品标题组成"]', cfg.title);
    log('  已填标题:', cfg.title.slice(0,20));

    // ===== 旗舰店：改版后（2026-10）发布页第一步已无「手动选择商品分类」弹窗 =====
    // 类目在点「下一步」后由系统 predictCate 按标题自动预测填入（详情页可「修改分类」），
    // 品牌也由旗舰店资质自动带出（详情页显示 OSHIYI/欧世艺），故跳过旧弹窗选类目/选品牌两步。

    // ===== 旗舰店：检测商品分类是否为空（predictCate 未预测出类目）=====
    // task_471 教训：predictCate 按标题预测，标题无类目词（如「酒杯/酒盅」）时预测不出，
    // 「商品分类」为空 → 「下一步」被前置校验拦截。需点「选择分类」手动选。
    const _catEmpty = await ev(c, `(()=>{
      const t=(document.body.innerText||'').replace(/\\s+/g,' ');
      return t.includes('暂无推荐的分类') || t.includes('点击手动选择分类');
    })()`);
    if(_catEmpty){
      log('  商品分类未预测，手动选择');
      const _selBtn = await ev(c, `(()=>{
        const b=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&(e.textContent||'').trim()==='选择分类');
        if(!b) return null;
        b.scrollIntoView({block:'center'});
        const r=b.getBoundingClientRect();
        return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)};
      })()`);
      if(_selBtn){
        await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_selBtn.x-40,y:_selBtn.y});
        await sleep(150);
        await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_selBtn.x,y:_selBtn.y});
        await sleep(300);
        await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:_selBtn.x,y:_selBtn.y,button:'left',clickCount:1});
        await sleep(100);
        await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:_selBtn.x,y:_selBtn.y,button:'left',clickCount:1});
        await sleep(2500);
        const _sel = await searchAndSelectCategory();
        log('  手动选类目:', _sel);
        await sleep(1500);
      } else {
        log('  ⚠️ 未找到「选择分类」按钮');
      }
    }

    // ===== 旗舰店：分类+品牌均自动带出，无需手动选择 =====
    // task_484 实测：predictCate 多候选时第一个分类默认 checked，品牌「OSHIYI/欧世艺」由旗舰店资质自动带出，
    // 直接点「下一步」即可跳转。旧代码点「查看可用品牌」打开资质 Modal 反而破坏已带出的品牌状态，导致下一步被拦截。

    // ===== 旗舰店：下一步（点击 + 轮询重试，图片上传完成前点击会被静默拦截）=====
    log('  点「下一步」进入详情页');
    let _jumped=false;
    for(let _ni=0; _ni<5 && !_jumped; _ni++){
      await sleep(3000);  // 点击前等3秒：图片上传/predictCate 未就绪时点「下一步」会被前置校验静默拦截
      const nextClick=await cdpClickByText(c,'下一步');
      log('  下一步:', nextClick);
      for(let _wi=0; _wi<3; _wi++){
        await sleep(3000);
        const _h=await ev(c,'location.href');
        if(/goods_add\/index/.test(_h||'')){ _jumped=true; break; }
      }
      if(!_jumped && _ni<4) log('  未跳转，重试点击…');
    }
    const hrefF=await ev(c,'location.href');
    log('  详情页:', hrefF ? hrefF.slice(0,100) : '(空)');
    if(!_jumped || !hrefF || !/goods_add\/index/.test(hrefF)){ log('❌ 未跳转发布页，终止'); c.ws.close(); process.exit(1); }
    // 验证详情页自动预测的类目是否匹配目标类目；不匹配则点「修改分类」重选
    const catCheck = await ev(c, `(()=>{
      const leaves=[...document.querySelectorAll('*')].filter(x=>x.children.length===0&&(x.textContent||'').trim()&&x.getBoundingClientRect().width>0);
      const idx=leaves.findIndex(x=>(x.textContent||'').trim()==='商品分类');
      if(idx>=0){ for(let i=idx+1;i<leaves.length&&i<idx+5;i++){ const t=(leaves[i].textContent||'').trim(); if(t&&t.includes('>')) return t; } }
      return '';
    })()`);
    log('  自动预测类目:', catCheck || '(未读到)');
  } else {
    // ===== 普通店：先选类目 =====
    // 连续点击失败后关掉页面重新发布（task_2485 教训：浮层收起偶发失败 + 点击时序问题，
    // 页面状态已脏时重新导航能重置，比整体重跑 scrape+ai 更快更精准）。
    let _cfJumped=false;
    let _cfHref='';
    for(let _round=0; _round<3 && !_cfJumped; _round++){
      if(_round>0){
        log('  🔄 第 '+(_round+1)+' 轮：关掉页面重新发布…');
        await c.send('Page.navigate',{url:'about:blank'});
        await sleep(1500);
        await c.send('Page.navigate',{url:'https://mms.pinduoduo.com/goods/category'});
        await sleep(6000);
      }
      log('[1/8] 选类目: ' + cfg.categoryPath);
      const sel=await searchAndSelectCategory();
      log('  类目选择:', sel);
      if(sel!=='ok'){ log('  类目未匹配，换轮重试'); continue; }
      await sleep(2000);
      // 收起类目搜索下拉浮层：搜索后浮层(Portal)覆盖底部「确认发布该类商品」按钮，
      // 直接点按钮坐标会命中搜索项(如"汽配摩托")，点击无效不跳转（task_2483/2475 教训）。
      // 解决：点页面右上角空白让搜索框失焦、浮层收起，循环直到按钮暴露(elementFromPoint 命中按钮)。
      for(let _bl=0; _bl<4; _bl++){
        const _exposed = await ev(c, `(()=>{
          const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').trim().replace(/\\s+/g,' ').includes('确认发布该类商品'));
          if(!b)return 'NOBTN';
          const r=b.getBoundingClientRect();
          const h=document.elementFromPoint(Math.round(r.x+r.width/2), Math.round(r.y+r.height/2));
          return (h===b||b.contains(h))?'EXPOSED':'COVERED';
        })()`);
        if(_exposed==='EXPOSED'){ log('  确认按钮已暴露(浮层已收起)'); break; }
        const _pt = await ev(c, `(()=>JSON.stringify({x:window.innerWidth-40, y:Math.round(window.innerHeight*0.15)}))()`);
        let _px=0,_py=0; try{ const _p=JSON.parse(_pt); _px=_p.x; _py=_p.y; }catch(e){}
        await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_px,y:_py});
        await sleep(120);
        await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:_px,y:_py,button:'left',clickCount:1});
        await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:_px,y:_py,button:'left',clickCount:1});
        await sleep(1200);
      }
      // 真实轨迹点击（btn.click() JS 合成点击被 React 静默拦截，不跳转发布页）
      for(let _ci=0; _ci<5 && !_cfJumped; _ci++){
        const confirm=await cdpClickByText(c,'确认发布该类商品');
        log('  类目确认:', confirm, '('+(_ci+1)+'/5)');
        if(confirm!=='clicked'){ log('  类目确认按钮未找到/点击失败，换轮重试'); break; }
        await sleep(3000);
        _cfHref=await ev(c,'location.href');
        if(/goods_add\/index/.test(_cfHref||'')){ _cfJumped=true; break; }
        if(_ci<4) log('  未跳转，重试点击…');
      }
      if(_cfJumped) break;
    }
    log('  发布页:', _cfHref);
    if(!_cfJumped){ log('❌ 未跳转发布页，终止（已重试 3 轮）'); c.ws.close(); process.exit(1); }

    // ===== 普通店：上传主图（selector 精确指向主图区 + 上传后验证重试）=====
    log('[2/8] 上传主图', cfg.images.length, '张');
    // 主图区 file input：2026-11 改版后为 MmsUiUploadPicVideoButton（accept=image），旧 MaterialModalButton 已失效。
    const _mainImgSels=['[class*="MmsUiUploadPicVideoButton"] input[type="file"][accept*="image"]','[class*="MaterialModalButton"] input[type="file"][accept*="image"]','[class*="uploadImgEnter"] input[type="file"][accept*="image"]'];
    let _mUp=false;
    for(let _mi=0; _mi<4 && !_mUp; _mi++){
      try{
        // 先 hover 展开上传菜单（file input 藏在 goodsCarousel_btns display:none 里，不展开 React 静默丢弃上传）
        const _hp=await ev(c, `(()=>{const e=document.querySelector('[class*="goodsCarousel_originEnter"],[class*="goodsCarousel_uploadImgEnter"]');if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
        if(_hp && _hp.x){ await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_hp.x,y:_hp.y}); await sleep(1000); }
        const _doc=await c.send('DOM.getDocument',{depth:3});
        let _qi=null;
        for(const _msel of _mainImgSels){
          const _qq=await c.send('DOM.querySelector',{nodeId:_doc.root.nodeId, selector:_msel});
          if(_qq && _qq.nodeId){ _qi=_qq; break; }
        }
        if(_qi && _qi.nodeId){
          await c.send('DOM.setFileInputFiles',{nodeId:_qi.nodeId, files:cfg.images.slice(0,10)});
          await sleep(8000);
          const _cnt=await ev(c, `(()=>{
            const sel=document.querySelector('[class*="goodsCarousel_selected"]');
            if(sel){const t=(sel.innerText||sel.textContent||'').trim();const a=t.indexOf('(');const s=t.indexOf('/');const b=t.indexOf(')');if(a>=0&&s>a&&b>s){const n=parseInt(t.slice(a+1,s));if(!isNaN(n))return n;}}
            let n=0;
            const mms=[...document.querySelectorAll('[class*="MaterialModalButton"]')];
            mms.forEach(function(mm){if(!mm.querySelectorAll)return;[...mm.querySelectorAll('[class*="imageBox"]')].forEach(function(x){const st=x.getAttribute?x.getAttribute('style')||'':'';if(st.indexOf('background-image')>=0)n++;});});
            return n;
          })()`);
          if(_cnt>0){ _mUp=true; log('  上传完成', _cnt, '张'); }
          else if(_mi<3){ log('  ⚠️ 主图未生效(0张)，重试…'); }
          else { log('  ⚠️ 主图上传未生效(仍0张)，继续（提交前会再校验）'); }
        } else {
          log('  ⚠️ 未找到主图 file input，重试…');
          await sleep(3000);
        }
      }catch(e){ log('  上传异常:', e.message); await sleep(3000); }
    }

    // ===== 普通店：填标题 =====
    log('[3/8] 填标题');
    const titleVal=await ev(c, `(()=>{const i=document.querySelector('input[placeholder*="商品标题组成"]');return i?i.value:undefined})()`);
    if(titleVal){ log('  标题已填，跳过:', titleVal.slice(0,20)); }
    else{
      await fillByType(c, 'input[placeholder*="商品标题组成"]', cfg.title);
      log('  已填标题:', cfg.title.slice(0,20));
    }
  }

  // ===== Step 4: 填规格（幂等） =====
  log('[4/8] 填规格');
  // 删除多余的规格类型：页面默认规格类型数 > config.specs 数时，删掉多余的（从最后一个开始删）
  // #2916 垃圾桶教训：垃圾桶类目默认 2 个规格类型（款式+颜色），config 只有 1 维（款式），
  // 不删「颜色」会导致 SKU 表格 2 维、价格库存只填 3/6 失败。
  {
    const _pageSpecCnt = await ev(c, `(()=>document.querySelectorAll('input[placeholder^="规格类型"]').length)()`);
    if(_pageSpecCnt > cfg.specs.length){
      for(let _d=0; _d < (_pageSpecCnt - cfg.specs.length); _d++){
        const _delPos = await ev(c, `(()=>{const btns=[...document.querySelectorAll('a')].filter(b=>(b.textContent||'').trim()==='删除规格类型');if(!btns.length)return null;const b=btns[btns.length-1];b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
        if(_delPos && _delPos.x){
          await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_delPos.x-30,y:_delPos.y});
          await sleep(150);
          await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_delPos.x,y:_delPos.y});
          await sleep(300);
          await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:_delPos.x,y:_delPos.y,button:'left',clickCount:1});
          await sleep(100);
          await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:_delPos.x,y:_delPos.y,button:'left',clickCount:1});
          await sleep(1500);
          // 点确认弹窗的「删除」按钮（#2916：删除规格类型有二次确认弹窗「确认要删除吗」）
          const _okPos = await ev(c, `(()=>{const b=document.querySelector('[class*="MDL_okBtn"]');if(!b)return null;const r=b.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
          if(_okPos && _okPos.x){
            await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_okPos.x,y:_okPos.y});
            await sleep(200);
            await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:_okPos.x,y:_okPos.y,button:'left',clickCount:1});
            await sleep(80);
            await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:_okPos.x,y:_okPos.y,button:'left',clickCount:1});
            await sleep(1500);
            log('  已确认删除规格类型');
          } else {
            log('  ⚠️ 未找到确认删除按钮');
          }
          log('  删除多余规格类型（第' + (_d+1) + '个）');
        } else {
          log('  ⚠️ 未找到「删除规格类型」按钮，跳过删除');
          break;
        }
      }
      const _afterCnt = await ev(c, `(()=>document.querySelectorAll('input[placeholder^="规格类型"]').length)()`);
      log('  删除后规格类型数:', _afterCnt, '（config 维度', cfg.specs.length, '）');
    }
  }
  // 第一遍：先设置所有规格类型（避免改选规格类型2时清空规格类型1已填的值）
  for(let si=0; si<cfg.specs.length; si++){
    const spec=cfg.specs[si];
    const ph = si===0?'规格类型1':'规格类型2';
    const specTypeVal = await ev(c, `(()=>{const i=document.querySelector('input[placeholder="${ph}"]');return i?i.value:undefined})()`);
    if(specTypeVal === spec.type){
      log(`  规格类型${si+1} 已填[${specTypeVal}]，跳过`);
    } else {
      if(specTypeVal) log(`  规格类型${si+1} 当前[${specTypeVal}] 需改为[${spec.type}]`);
      // input 不存在则先点「添加规格类型」（某些类目默认无规格类型占位）
      const hasInp = await ev(c, `(()=>{const i=document.querySelector('input[placeholder="${ph}"]');return !!i})()`);
      if(!hasInp){
        await ev(c,`(()=>{const btn=[...document.querySelectorAll('button')].find(b=>(b.textContent||'').trim().includes('添加规格类型'));if(btn){btn.scrollIntoView({block:'center'});btn.click();return 'ok';}return 'no'})()`);
        await sleep(2000);
      }
      // 点 input 打开下拉 + 选规格类型（改选需重试：React 受控下拉点击后 value 不立即变）
      // task_2774 教训：点「款式」返回 ok 但 value 仍是「尺寸」→ SKU 表结构异常 → 价格库存只填 3/6 漏 SKU
      let selType='no', selVal='';
      // 先打开下拉 dump 可选规格类型；spec.type 不在其中则 fallback（拼多多按类目限制可选规格类型，AI 可能生成不存在的「款式」等）
      await ev(c,`(()=>{const inp=document.querySelector('input[placeholder="${ph}"]');if(inp){inp.scrollIntoView({block:'center'});inp.click();inp.focus();return 'ok'}return 'no'})()`);
      await sleep(1600);
      const _availTypes=await ev(c,`(()=>{const items=[...document.querySelectorAll('*')].filter(e=>e.children.length===0&&(e.textContent||'').trim()&&(e.textContent||'').trim().length<=4&&e.getBoundingClientRect().width>=150&&e.getBoundingClientRect().width<=320);return [...new Set(items.map(e=>(e.textContent||'').trim()))];})()`);
      let _targetType=spec.type;
      if(_availTypes && _availTypes.length && !_availTypes.includes(spec.type)){
        const _vals=(spec.values||[]).join(' ');
        let _fb='';
        if(/CM|cm|寸|毫米|mm/i.test(_vals)) _fb='尺寸';
        else if(/kg|克|斤|磅|g/i.test(_vals)) _fb='重量';
        else if(_availTypes.includes('型号')) _fb='型号';
        else if(_availTypes.includes('尺码')) _fb='尺码';
        else _fb=_availTypes[0];
        if(_fb && _availTypes.includes(_fb)){ _targetType=_fb; log(`  ⚠️ 规格类型「${spec.type}」不在可选列表，改用「${_fb}」`); }
      }
      for(let _try=0; _try<5 && selVal!==_targetType; _try++){
        // 确保下拉打开（第一次点 input 打开；后续若已关则重开）
        await ev(c,`(()=>{const inp=document.querySelector('input[placeholder="${ph}"]');if(inp){inp.scrollIntoView({block:'center'});inp.click();inp.focus();return 'ok'}return 'no'})()`);
        await sleep(1600);
        // 真实鼠标点击目标类型选项（只找下拉浮层宽 150-320 的选项，排除页面左侧窄标签；dispatchEvent 合成事件对 React 受控下拉无效）
        const _spos=await ev(c,`(()=>{const items=[...document.querySelectorAll('*')].filter(e=>(e.textContent||'').trim()===${JSON.stringify('_TARGET_')}&&e.children.length===0&&e.getBoundingClientRect().width>=150&&e.getBoundingClientRect().width<=320&&e.getBoundingClientRect().height>0);if(!items.length)return null;const el=items[items.length-1];el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`.replace('_TARGET_', _targetType));
        if(_spos && _spos.x){
          await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_spos.x-30,y:_spos.y});
          await sleep(150);
          await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_spos.x,y:_spos.y});
          await sleep(300);
          await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:_spos.x,y:_spos.y,button:'left',clickCount:1});
          await sleep(100);
          await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:_spos.x,y:_spos.y,button:'left',clickCount:1});
          selType='clicked';
        } else {
          selType='no';
        }
        await sleep(1300);
        // 验证 value 是否真变成 targetType
        selVal = await ev(c, `(()=>{const i=document.querySelector('input[placeholder="${ph}"]');return i?i.value:''})()`);
        if(selVal !== _targetType && _try < 4) log(`  规格类型${si+1}: 第${_try+1}次设[${_targetType}] value=[${selVal}]，重试…`);
      }
      log(`  规格类型${si+1}: 设为 ${_targetType} [${selType}, value=${selVal}]`);
      if(selVal !== _targetType){
        log(`  ❌ 规格类型${si+1} 切换失败（仍为 ${selVal}），终止避免 SKU 表错乱漏填`);
        c.ws.close();
        process.exit(1);
      }
    }
  }
  // 第二遍：填所有规格值（幂等：只填空 input）
  for(let si=0; si<cfg.specs.length; si++){
    const spec=cfg.specs[si];
    // 填规格值（幂等：只填空 input）
    let filled=0;
    for(const v of spec.values){
      const f=await ev(c,`(()=>{const inps=[...document.querySelectorAll('input')].filter(i=>!i.value && (/请输入规格名称/.test(i.placeholder||'') || /^自定义/.test(i.placeholder||'')));const inp=inps.sort((a,b)=>b.getBoundingClientRect().y-a.getBoundingClientRect().y)[0];if(!inp)return 'no empty';inp.scrollIntoView({block:'center'});const r=inp.getBoundingClientRect();window.__specInp=inp;return Math.round(r.x+r.width/2)+','+Math.round(r.y+r.height/2);})()`);
      if(f==='no empty'){ log(`  ⚠️ 规格值[${v}] 无空位`); continue; }
      await sleep(300);
      // 真实鼠标点击 input 获得焦点（#2916：JS click/focus 对垃圾桶类目规格值输入框失效，insertText 填不进去）
      const _xy=(f||'').split(',');
      if(_xy.length===2){
        const _x=parseInt(_xy[0]), _y=parseInt(_xy[1]);
        await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:_x,y:_y});
        await c.send('Input.dispatchMouseEvent',{type:'mousePressed',x:_x,y:_y,button:'left',clickCount:1});
        await c.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:_x,y:_y,button:'left',clickCount:1});
        await sleep(300);
      }
      const _cleanV = String(v).replace(/\|/g, '').trim();
      await c.send('Input.insertText',{text:_cleanV});
      await sleep(250);
      await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      // blur 失焦触发规格值标签化 + SKU 表格行生成（task_241 教训：最后一个规格值 Enter 不触发行生成，blur 才触发——实测 blur 后 tr 4→6）
      await ev(c, `(()=>{const a=document.activeElement;if(a&&a.tagName==='INPUT'){a.blur();}if(window.__specInp&&window.__specInp.blur){window.__specInp.blur();}return 'blurred'})()`);
      await sleep(600);
      filled++;
    }
    log(`  规格${si+1}[${spec.type}]: 填 ${filled}/${spec.values.length}`);
  }

  // ===== 构造 SKU 行（统一 1 维 / 2 维规格） =====
  const specsArr = cfg.specs || [];
  const skuRows = [];
  if(specsArr.length <= 1){
    // 1 维规格：每个规格值是独立 SKU 行，价格和预览图都按该值取
    const spec = specsArr[0] || {values: []};
    for(const v of spec.values){
      const price = cfg.priceBySpec2[v] || {pdd: 0, danmai: 0};
      const img = cfg.previewImages[v] || cfg.images[0];
      skuRows.push({price, img});
    }
  } else {
    // 2 维规格：笛卡尔积，价格按规格2值，预览图按规格1值
    const spec1 = specsArr[0].values, spec2 = specsArr[1].values;
    for(const v1 of spec1){
      for(const v2 of spec2){
        const price = cfg.priceBySpec2[v2] || {pdd: 0, danmai: 0};
        const img = cfg.previewImages[v1] || cfg.images[0];
        skuRows.push({price, img});
      }
    }
  }
  const totalSku = skuRows.length;
  log('  SKU 共', totalSku, '行（', specsArr.length, '维规格）');

  // ===== Step 5: 填价格库存（数据行 x 聚类定位列 + native setter 填值） =====
  // 教训（task_72/79）：①表头筛选框的 x 坐标 ≠ 数据行输入框 x 坐标，读表头定位列必然错位；
  // ②Input.insertText 对 React 受控 SKU 表格不可靠（填了又空，导致死循环）；
  // ③SKU 行有 4 列「库存/拼单价/单买价/规格编码」，规格编码也是 placeholder="请输入"，必须排除（只填前3列）。
  // 正确做法：直接对数据行输入框按 x 中心聚类成列（取前3列），用 native setter + dispatchEvent 填值。
  log('[5/8] 填价格库存（数据行 x 聚类 + native setter）');
  // 注入全局价格数组：每行 [库存, 拼单价, 单买价]
  const skuVals = skuRows.map(r => [String(cfg.stock), String(r.price.pdd), String(r.price.danmai)]);
  await ev(c, `window.__skuVals=${JSON.stringify(skuVals)};window.__filledRows=0;`);
  await ev(c, `window.scrollTo(0, 0)`);
  await sleep(1500);
  let totalFilled=0;
  let noProgress=0;
  for(let round=0; round<60; round++){
    const r = await ev(c, `(()=>{
      // 只在 SKU 表容器内找输入框（.skuModule > table > tbody > tr 数据行），排除顶部「价格及库存」批量设置区/底部批量设置区的干扰
      // (task_232 教训：全局找会把顶部「单买价」批量设置框 x~506 误当 SKU 价格列，导致库存/拼单价/单买价漏填)
      const _skuRoot=document.querySelector('.skuModule')||document.querySelector('.sku-list')||document;
      const inps=[..._skuRoot.querySelectorAll('input[placeholder="请输入"]')].filter(i=>i.getBoundingClientRect().width>0);
      if(!inps.length) return JSON.stringify({cols:0,rows:0,filled:0});
      // 1) 按 x 中心聚类成列（同一列 x 差 < 50）
      const colClusters=[];
      inps.forEach(el=>{
        const rc=el.getBoundingClientRect();
        const xc=rc.x+rc.width/2;
        let cl=colClusters.find(c=>Math.abs(c.x-xc)<50);
        if(!cl){cl={x:xc,items:[]};colClusters.push(cl);}
        cl.items.push(el);
      });
      colClusters.sort((a,b)=>a.x-b.x);
      // 前3列=库存/拼单价/单买价（第4列规格编码不填）
      if(colClusters.length<3) return JSON.stringify({cols:colClusters.length,rows:0,filled:0});
      const cols=colClusters.slice(0,3);
      // 2) 只聚类「空框」，按 y 中心聚类成空行（同一行 y 差 < 20）
      const rows=[];
      cols.forEach((cl,colIdx)=>{
        cl.items.forEach(el=>{
          if((el.value||'').trim()) return; // 只处理空框
          const rc=el.getBoundingClientRect();
          const yc=rc.y+rc.height/2;
          let row=rows.find(rr=>Math.abs(rr.y-yc)<20);
          if(!row){row={y:yc,cells:[]};rows.push(row);}
          row.cells.push({el:el,col:colIdx});
        });
      });
      rows.sort((a,b)=>a.y-b.y);
      // 每轮最多填 3 行（多 SKU 商品 17 行时，一次填 48 个值会触发 React 重渲染风暴导致 CDP 超时）
      rows.splice(3);
      // 3) native setter 填空框；空行 SKU 序号 = 已填行数(__filledRows) + 空行序号 ri
      const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
      const vals=window.__skuVals||[];
      const startRow=window.__filledRows||0;
      let filled=0;
      rows.forEach((row,ri)=>{
        const v=vals[startRow+ri];
        if(!v) return;
        row.cells.forEach(cell=>{
          const el=cell.el;
          const val=v[cell.col];
          if(val==null||val==='') return;
          setter.call(el,String(val));
          el.dispatchEvent(new Event('input',{bubbles:true}));
          el.dispatchEvent(new Event('change',{bubbles:true}));
          filled++;
        });
      });
      return JSON.stringify({cols:colClusters.length,rows:rows.length,filled:filled});
    })()`);
    let o={cols:0,rows:0,filled:0};
    try{ o=JSON.parse(r||'{}'); }catch(e){}
    totalFilled += o.filled||0;
    log('  第'+round+'轮: 列数'+o.cols+' 空行'+o.rows+' 填'+o.filled+'个');
    if(totalFilled >= totalSku*3) break;
    if(o.filled===0){ noProgress++; if(noProgress>=8) break; }
    else noProgress=0;
    // 累计已填行数（空行数 = 本轮填的行数）
    await ev(c, `window.__filledRows += ${o.rows||0};`);
    // 分步滚动到底：一次性 sc.scrollTop=scrollHeight 不触发 IPT 虚拟列表渲染（task_559+ 教训）。
    // 24 行 SKU 时 IPT 组件只渲染可视区附近行，最后 5 行滚动无法渲染（拼多多前端限制）。
    // 这里尽量滚动到底，能填多少填多少；填不满由后端减半重试兜底。
    for(let _si=0; _si<10; _si++){
      const _sr = await ev(c, `(()=>{
        const sku=document.querySelector('.skuModule')||document.querySelector('.sku-list')||document;
        let sc=null;
        for(const d of sku.querySelectorAll('div')){
          if(d.clientHeight>0 && d.scrollHeight>d.clientHeight+10){
            if(!sc || d.scrollHeight>sc.scrollHeight) sc=d;
          }
        }
        if(!sc) return JSON.stringify({done:true});
        const max=sc.scrollHeight-sc.clientHeight;
        sc.scrollTop=Math.min(sc.scrollTop+300, max);
        return JSON.stringify({done:sc.scrollTop>=max-1});
      })()`);
      let _sd={}; try{_sd=JSON.parse(_sr||'{}');}catch(e){}
      await sleep(200);
      if(_sd.done) break;
    }
    await ev(c, `(()=>{
      const sku=document.querySelector('.skuModule')||document.querySelector('.sku-list')||document;
      const empty=[...sku.querySelectorAll('input[placeholder="请输入"]')].filter(i=>(i.value||'').trim()==='');
      if(empty.length){ empty[empty.length-1].scrollIntoView({block:'center'}); }
      return 'scrolled';
    })()`);
    await sleep(600);
  }
  log('  累计填', totalFilled, '个单元格 / 目标', totalSku*3, '个');
  // 校验：价格库存必须填全，否则提交会产生「价格0/空」的错误商品
  // (task_232 教训：定位错位漏填时，提交前「错误计数0」拦不住，商品照样提交成价格0/空)
  if(totalFilled < totalSku*3){
    log('❌ 价格库存未填全（'+totalFilled+'/'+(totalSku*3)+'），终止避免提交错误商品');
    c.ws.close();
    process.exit(1);
  }

  // ===== Step 6: 上传规格预览图（逐个，每次找第一个未上传行） =====
  log('[6/8] 上传规格预览图');
  await ev(c,`window.scrollTo(0, document.body.scrollHeight)`);
  await sleep(1500);
  let k=0;
  for(const row of skuRows){
    if(k>=totalSku) break;
    // 找第一个含 file input 的 goods-sku-img（即当前未上传的行）
    const found=await ev(c,`(()=>{const imgs=[...document.querySelectorAll('.goods-sku-img')];const t=imgs.find(e=>e.querySelector('input[type="file"]'));if(!t)return 'no empty';t.scrollIntoView({block:'center'});return 'ok'})()`);
    if(found!=='ok'){ log('  ⚠️ 第'+(k+1)+'行无未上传槽位（可能已传满）'); break; }
    await sleep(400);
    const doc3=await c.send('DOM.getDocument',{depth:3});
    const qfi=await c.send('DOM.querySelector',{nodeId:doc3.root.nodeId, selector:'.goods-sku-img input[type="file"]'});
    if(!qfi || !qfi.nodeId){ log('  ⚠️ 定位 file input 失败'); break; }
    await c.send('DOM.setFileInputFiles',{nodeId:qfi.nodeId, files:[row.img]});
    await sleep(800);
    k++;
  }
  log('  预览图已传', k, '张 / 共', totalSku, '张');

  // ===== Step 7: 参考价 =====
  log('[7/8] 填参考价', cfg.refPrice);
  const refVal = await ev(c, `(()=>{const i=document.querySelector('input[placeholder*="应大于"]');return i?i.value:undefined})()`);
  if(refVal){ log('  参考价已填，跳过:', refVal); }
  else{
    const r=await fillByType(c, 'input[placeholder*="应大于"]', cfg.refPrice);
    log('  参考价填写:', r);
  }

  // ===== Step 7.5: 品牌（服饰/部分类目强制，未填会被资质拦截停在"编辑中"） =====
  // 关键：无品牌商品必须声明「无品牌/无注册商标」，否则提交后被品牌资质校验拦截（task_72 儿童手套教训）。
  log('[7.5/8] 处理品牌（无品牌则声明，避免资质拦截）');
  const brandState = await ev(c, `(()=>{
    var t=document.body.innerText;
    // 是否有品牌必填提示
    var needBrand=/品牌[^\n]{0,10}(必填|必选|请选择|\*)|\*品牌|品牌\s*\*/.test(t);
    // 品牌 Select 是否已选值
    var brandInput=document.querySelector('input[placeholder*="品牌"]');
    var brandVal=brandInput?brandInput.value:'';
    return JSON.stringify({needBrand:needBrand, brandVal:brandVal, hasBrandInput:!!brandInput});
  })()`);
  try{
    const _bs = JSON.parse(brandState || '{}');
    log('  品牌状态:', _bs.brandVal ? ('已填['+_bs.brandVal.slice(0,15)+']') : (_bs.hasBrandInput ? '空(需填)' : '无品牌输入框(该类目不要求)'));
    // 若品牌框存在且为空，尝试选「无品牌/无注册商标」
    if(_bs.hasBrandInput && !_bs.brandVal){
      // 点品牌 Select 打开下拉
      const opened=await ev(c, `(()=>{var i=document.querySelector('input[placeholder*="品牌"]');if(!i)return 0;i.scrollIntoView({block:'center'});i.click();i.focus();return 1})()`);
      await sleep(1200);
      // 找「无品牌/无注册商标」选项并点击（叶子文本精确匹配）
      const picked=await ev(c, `(()=>{
        var opts=[...document.querySelectorAll('*')].filter(e=>e.children.length===0&&/无品牌|无注册商标/.test((e.textContent||'').trim())&&e.getBoundingClientRect().width>0);
        if(opts.length){opts[opts.length-1].click();return opts[opts.length-1].textContent.trim();}
        return 'no option';
      })()`);
      log('  品牌选择:', picked);
    }
  }catch(e){ log('  品牌处理异常:', e.message); }

  // ===== Step 7.55: 填商品属性（材质/风格等，提升搜索推荐曝光） =====
  // task_551 教训：之前商品属性（材质/风格）完全没填，浪费流量。现从 cfg.attributes 读取（AI 提取+值映射），
  // 匹配发布页属性字段（label 含关键词）→ 点开 select → 选精确匹配的选项。
  log('[7.55/8] 填商品属性');
  try{
    const _attrs = cfg.attributes || {};
    const _attrEntries = Object.entries(_attrs).filter(([k,v])=>v && String(v).trim());
    if(_attrEntries.length){
      // 字段名映射：attributes 键 → 拼多多属性 label 关键词
      const _fieldMap = { '材质':'重要材质', '风格':'风格', '类型':'摆放类别', '使用形式':'摆放类别' };
      for(const [_k, _v] of _attrEntries){
        const _val = String(_v).trim();
        const _labelKw = _fieldMap[_k] || _k;
        // 找 label（去空格后含 labelKw）→ 关联 select → 点开
        const _pick = await ev(c, `(()=>{
          const lbl=[...document.querySelectorAll('label')].find(e=>{const t=(e.textContent||'').replace(/\\s+/g,'');return t.includes(${JSON.stringify(_labelKw)})&&e.getBoundingClientRect().width>0;});
          if(!lbl) return 'no_label';
          let item=lbl.parentElement;
          for(let i=0;i<5&&item;i++){ if(item.querySelector('[data-testid="beast-core-select"]')) break; item=item.parentElement; }
          const sel=item?item.querySelector('[data-testid="beast-core-select"]'):null;
          if(!sel) return 'no_select';
          const head=sel.querySelector('[data-testid="beast-core-select-header"]')||sel;
          head.scrollIntoView({block:'center'});
          head.click();
          return 'opened';
        })()`);
        if(_pick!=='opened'){ log('  ['+_k+'='+_val+'] '+_pick+'，跳过'); continue; }
        await sleep(2500);
        // 找精确匹配选项（叶子文本 == 值），取最后一个命中（避开页面其他干扰）
        const _sel = await ev(c, `(()=>{
          const opts=[...document.querySelectorAll('*')].filter(e=>e.children.length===0&&(e.textContent||'').trim()===${JSON.stringify(_val)}&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0);
          if(opts.length){ opts[opts.length-1].click(); return opts[opts.length-1].textContent.trim(); }
          return 'no_match';
        })()`);
        log('  ['+_k+'] '+_val+' => '+( _sel==='no_match' ? '未匹配到选项，跳过' : '已选['+_sel+']'));
        await ev(c, `document.body.click()`);  // 关闭下拉
        await sleep(600);
      }
    } else {
      log('  无商品属性（attributes 空），跳过');
    }
  }catch(e){ log('  填属性异常:', e.message); }

  // ===== Step 7.6: 运费模板（选「多仓」开头的模板） =====
  // 运费模板字段在「服务与承诺」区块，是 beast-core select「请选择运费模板」
  // （实测闲时来/嘉裕无「推荐默认模板/其他模板」radio）。点「展开修改」展开字段 →
  // 点 select 下拉 → 选「多仓」开头的模板 → 填物流重量。
  log('[7.6/8] 选运费模板（多仓开头）');
  const _freightPrefix = (cfg.freightPrefix || '多仓').toString();
  try{
    // 0) 点「展开修改」展开运费模板字段（默认折叠 .template-box display:none，
    //    不展开 radio 一直 rect 0，task_443 教训）
    //    task_539+ 教训：重新登录后 dispatchMouseEvent 真实点击失效（窗口状态变化），
    //    改用 element.click() 直接触发 React 展开。
    const _e0 = await ev(c, `(()=>{
      const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&(e.textContent||'').trim()==='展开修改');
      if(!el) return 'no_expand';
      el.scrollIntoView({block:'center'});
      el.click();
      return 'ok';
    })()`);
    log('  运费模板-展开修改:', _e0);
    if(_e0!=='no_expand'){
      await sleep(2000);  // 等 .template-box 展开
    }
    // 1) 滚动到「其他模板」radio 并轮询等渲染（展开后 radio 才可见），渲染后用真实鼠标点击
    //    （task_441/443 教训：JS click 不触发 React radio 选中，且坐标 0 时点击无效）
    //    注：新建页(type=add)展开后有「推荐默认/其他模板」radio；编辑页(type=edit)是 select。
    //    之前误判编辑页无 radio 删掉了此逻辑，导致新建时漏选「其他模板」→ select 不渲染 → 多仓/重量全失效。
    let _f1ok=false;
    for(let _ri=0;_ri<12;_ri++){
      const _f1 = await ev(c, `(()=>{
        const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&(e.textContent||'').trim()==='其他模板'&&e.getBoundingClientRect().width>0);
        if(!el) return JSON.stringify({err:'no_other'});
        let rc=el.getBoundingClientRect();
        if(rc.width>0&&rc.height>0){ el.scrollIntoView({block:'center'}); rc=el.getBoundingClientRect(); }
        const _rb=el.closest('[data-testid="beast-core-radio"]');
        return JSON.stringify({x:Math.round(rc.x+rc.width/2), y:Math.round(rc.y+rc.height/2), w:Math.round(rc.width), h:Math.round(rc.height), checked:_rb?_rb.getAttribute('data-checked'):'false'});
      })()`);
      let _pt={};
      try{ _pt=JSON.parse(_f1||'{}'); }catch(e){}
      if(_pt.err==='no_other'){
        // 「展开修改」后展开慢，继续向下滚动 + 等待重试（task_467 教训：不要立即 break，否则运费模板漏改）
        await ev(c, `window.scrollBy(0,300)`);
        await sleep(1000);
        continue;
      }
      if(_pt.x&&_pt.y&&_pt.w>0&&_pt.h>0){
        if(_pt.checked==='true'){ _f1ok=true; }  // 已选中，直接走后续
        else{
          // task_539+ 教训：dispatchMouseEvent 失效，改用 element.click() 点 radio label
          const _clk=await ev(c, `(()=>{
            const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&(e.textContent||'').trim()==='其他模板'&&e.getBoundingClientRect().width>0);
            if(!el) return 'no';
            const label=el.closest('[data-testid="beast-core-radio"]');
            if(!label) return 'no_label';
            label.click();
            const input=label.querySelector('input[type="radio"]');
            if(input) input.click();
            return label.getAttribute('data-checked');
          })()`);
          _f1ok = (_clk==='true');
        }
        break;
      }
      // 坐标还是 0（未渲染）：向下滚动触发懒加载后重试
      await ev(c, `window.scrollBy(0,300)`);
      await sleep(1000);
    }
    log('  运费模板-点击其他模板:', _f1ok?'done':'failed');
    // 兜底：闲时来新 UI（template-box 折叠 display:none，radio 不可见），真实鼠标点击找不到 radio。
    // 改为 JS 强制展开 template-box + JS click radio 的 input（原生 input.click 才触发 React 选中，真实鼠标事件无效）。
    if(!_f1ok){
      await ev(c, `(()=>{
        const box=document.querySelector('#cost_template_id');
        if(box){ box.style.display='block'; box.style.height='auto'; }
        const line=document.querySelector('.goods-basic-line.template');
        if(line){ line.style.height='auto'; line.style.overflow='visible'; }
        const label=[...document.querySelectorAll('#cost_template_id [data-testid="beast-core-radio"]')].find(e=>(e.textContent||'').trim()==='其他模板');
        if(label){
          label.click();
          const input=label.querySelector('input[type="radio"]');
          if(input){
            // native setter 设 checked + 触发 change，强制 React 受控组件切换（task_539+ 兜底）
            const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'checked').set;
            setter.call(input,true);
            input.dispatchEvent(new Event('click',{bubbles:true}));
            input.dispatchEvent(new Event('change',{bubbles:true}));
          }
        }
        return 'done';
      })()`);
      await sleep(2000);
      const _chk2 = await ev(c, `(()=>{
        const label=[...document.querySelectorAll('#cost_template_id [data-testid="beast-core-radio"]')].find(e=>(e.textContent||'').trim()==='其他模板');
        return label?label.getAttribute('data-checked'):'no';
      })()`);
      if(_chk2==='true'){ _f1ok=true; log('  其他模板(JS兜底)已选中'); }
      else log('  其他模板(JS兜底)仍失败:', _chk2);
    }
    if(_f1ok){
      await sleep(2000);  // 选中后等 2 秒渲染 select 下拉
      // 2) 滚动到运费模板字段 + 轮询等 select 渲染（React 懒加载，需滚动到才渲染）
      let _selReady=false;
      for(let _i=0;_i<12;_i++){
        const _h=await ev(c, `(()=>{
          const lbl=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&(e.textContent||'').trim()==='运费模板'&&e.tagName==='LABEL');
          if(lbl) lbl.scrollIntoView({block:'center'});
          const sel=document.querySelector('[id="service.cost_template_id"] [data-testid="beast-core-select"], #cost_template_id [data-testid="beast-core-select"]');
          if(!sel) return -1;
          return Math.round(sel.getBoundingClientRect().height);
        })()`);
        if(_h>0){ _selReady=true; break; }
        await ev(c, `window.scrollBy(0,300)`);
        await sleep(1000);
      }
      log('  运费模板-select 渲染:', _selReady?'ok':'超时未渲染');
      if(!_selReady){
        log('  ⚠️ 运费模板 select 未渲染，保持默认（店铺默认运费模板）');
      } else {
        // 3) element.click() 点 select 展开下拉（task_539+ 教训：dispatchMouseEvent 失效）
        const _clickSel=await ev(c, `(()=>{
          const sel=document.querySelector('[id="service.cost_template_id"] [data-testid="beast-core-select"], #cost_template_id [data-testid="beast-core-select"]');
          if(!sel) return 'no_select';
          const head=sel.querySelector('[data-testid="beast-core-select-header"]')||sel;
          head.scrollIntoView({block:'center'});
          head.click();
          return 'ok';
        })()`);
        log('  运费模板-select 点击:', _clickSel);
        await sleep(2500);
        // 3.5) 检测下拉内容（「无结果」= options 空，店铺无模板或数据未加载）
        const _dd = await ev(c, `(()=>{
          const panels=[...document.querySelectorAll('[class*="dropdownPanel"],[class*="DropdownPanel"]')].filter(p=>{const r=p.getBoundingClientRect();return r.width>0&&r.height>0;});
          if(!panels.length) return 'no_dropdown';
          return (panels[0].innerText||'').trim().replace(/\\s+/g,' ').slice(0,120);
        })()`);
        log('  运费模板-下拉内容:', _dd);
        // 4) 找「多仓」开头的模板项并点击（可见叶子文本节点，取最后一个命中，避开页面其他干扰）
        const _f3 = await ev(c, `(()=>{
          const prefix=${JSON.stringify(_freightPrefix)};
          const items=[...document.querySelectorAll('*')].filter(e=>{
            const t=(e.textContent||'').trim();
            const rc=e.getBoundingClientRect();
            return e.children.length===0 && t.startsWith(prefix) && t.length<80 && rc.width>0 && rc.height>0;
          });
          if(!items.length) return 'no_match:'+prefix;
          const target=items[items.length-1];
          target.click();
          return (target.textContent||'').trim();
        })()`);
        if(_f3 && _f3.startsWith('no_match')){
          log('  ⚠️ 运费模板：未找到「'+_freightPrefix+'」开头的模板，保持默认（请检查该店铺是否已配置多仓模板）');
        } else {
          log('  运费模板-已选中:', _f3);
          // 5) 填物流重量（多仓按重模板需要）
          if(cfg.logisticsWeight){
            // task_445 教训：选完「按重量」模板后物流重量字段才出现（React 条件渲染），
            // 且在页面更下方（y~4237，运费模板 y~3864）是懒加载。选完立即找 label → no_label（width=0 未渲染）。
            // 需先滚动到字段位置 + 轮询等 label 渲染出来。
            let _lblReady=false;
            for(let _i=0;_i<16;_i++){
              const _chk = await ev(c, `(()=>{
                const lbl=[...document.querySelectorAll('label')].find(e=>/物流重量|商品重量/.test((e.textContent||'').trim())&&e.getBoundingClientRect().width>0);
                if(lbl){ lbl.scrollIntoView({block:'center'}); return 'ok'; }
                return 'no';
              })()`);
              if(_chk==='ok'){ _lblReady=true; break; }
              await ev(c, `window.scrollBy(0,300)`);
              await sleep(800);
            }
            if(!_lblReady){
              log('  物流重量-未找到输入框(label未渲染)，跳过（需人工补填）');
            } else {
              const _wr = await ev(c, `(()=>{
                const lbl=[...document.querySelectorAll('label')].find(e=>/物流重量|商品重量/.test((e.textContent||'').trim())&&e.getBoundingClientRect().width>0);
                if(!lbl) return 'no_label';
                lbl.scrollIntoView({block:'center'});
                let item=lbl;
                for(let i=0;i<10&&item;i++){ const _ins=[...item.querySelectorAll('input')].filter(i=>i.type!=='radio'&&i.type!=='checkbox'&&i.type!=='hidden'&&i.getBoundingClientRect().width>0); if(_ins.length) break; item=item.parentElement; }
                const inps=item?[...item.querySelectorAll('input')].filter(i=>i.type!=='radio'&&i.type!=='checkbox'&&i.type!=='hidden'&&i.getBoundingClientRect().width>0):[];
                if(!inps.length) return 'no_input';
                const inp=inps[0];
                inp.scrollIntoView({block:'center'}); inp.click(); inp.focus();
                return 'ok';
              })()`);
              if(_wr==='ok'){
                await sleep(300);
                await c.send('Input.insertText',{text:String(cfg.logisticsWeight)});
                await sleep(200);
                log('  物流重量-已填:', cfg.logisticsWeight, 'kg');
              } else {
                log('  物流重量-未找到输入框('+_wr+')，跳过（需人工补填）');
              }
            }
          }
        }
      }
    }
  }catch(e){ log('  运费模板选择异常:', e.message); }

  // ===== Step 7.7: 上传详情图（商详装修区，quick_decoration）=====
  // 1688 抓的 detailImages（商品详情长图）上传到拼多多「商品详情」商详装修区。
  // 无详情图时跳过（拼多多自动用轮播图填充商详）。
  log('[7.7/8] 上传详情图');
  try{
    const _dImgs = cfg.detailImages || [];
    if(_dImgs.length){
      // 商详装修区 file input：位于 quick_decoration 容器内（与主图区 uploadImgEnter 区分）
      const _detailSel='[class*="quick_decoration"] input[type="file"][accept*="image"]';
      let _dUp=false;
      for(let _di=0; _di<3 && !_dUp; _di++){
        try{
          const _qdoc = await c.send('DOM.getDocument',{depth:3});
          const _qfi = await c.send('DOM.querySelector',{nodeId:_qdoc.root.nodeId, selector:_detailSel});
          if(_qfi && _qfi.nodeId){
            await c.send('DOM.setFileInputFiles',{nodeId:_qfi.nodeId, files:_dImgs});
            await sleep(8000);
            // task_595 教训：详情图上传后 React 可能未生效（商详装修图仍空），需验证 img/bg 数量
            const _dcnt=await ev(c, `(()=>{
              const box=[...document.querySelectorAll('[class*="quick_decoration"]')];
              const imgs=box.reduce((n,e)=>n+(e.querySelectorAll?[...e.querySelectorAll('img')].length:0),0);
              const bgs=box.filter(e=>(e.getAttribute('style')||'').includes('background-image')).length;
              return imgs+bgs;
            })()`);
            if(_dcnt>0){ _dUp=true; log('  详情图上传', _dImgs.length, '张（生效', _dcnt, '）'); }
            else if(_di<2){ log('  ⚠️ 详情图未生效(0张)，重试…'); }
            else { log('  ⚠️ 详情图上传未生效(仍0张)，继续（提交前会再校验）'); }
          } else {
            log('  ⚠️ 未找到商详装修区 file input，跳过详情图');
            break;
          }
        }catch(e){ log('  详情图上传异常:', e.message); break; }
      }
    } else {
      log('  无详情图（detailImages 空），跳过（拼多多自动用轮播图填充商详）');
    }
  }catch(e){ log('  详情图上传异常:', e.message); }

  // ===== Step 8: 提交 =====
  log('[8/8] 提交前检查');
  const err=await ev(c,`(()=>{const m=document.body.innerText.match(/错误（(\d+)）/);return m?m[0]:'错误（0）'})()`);
  log('  错误计数:', err);
  // 图片兜底校验（task_595/598 教训：上传日志成功但 React 未生效，提交被拦截「轮播图/商详装修图为空」）
  // 提交前再查一次主图/详情图是否真的有图，空则重传。
  const _imgStat=await ev(c, `(()=>{
    const mainCnt=()=>{const sel=document.querySelector('[class*="goodsCarousel_selected"]');if(sel){const t=(sel.innerText||sel.textContent||'').trim();const a=t.indexOf('(');const s=t.indexOf('/');const b=t.indexOf(')');if(a>=0&&s>a&&b>s){const n=parseInt(t.slice(a+1,s));if(!isNaN(n))return n;}}let n=0;const mms=[...document.querySelectorAll('[class*="MaterialModalButton"]')];mms.forEach(function(mm){if(!mm.querySelectorAll)return;[...mm.querySelectorAll('[class*="imageBox"]')].forEach(function(x){const st=x.getAttribute?x.getAttribute('style')||'':'';if(st.indexOf('background-image')>=0)n++;});});return n;};
    const detailCnt=()=>{const box=[...document.querySelectorAll('[class*="quick_decoration"]')];const imgs=box.reduce((n,e)=>n+(e.querySelectorAll?[...e.querySelectorAll('img')].length:0),0);const bgs=box.filter(e=>(e.getAttribute('style')||'').includes('background-image')).length;return imgs+bgs;};
    return {main:mainCnt(), detail:detailCnt()};
  })()`);
  log('  图片兜底校验: 主图', (_imgStat&&_imgStat.main)||0, '张 / 详情图', (_imgStat&&_imgStat.detail)||0, '张');
  if((!(_imgStat&&_imgStat.main)) && cfg.images.length){
    log('  ⚠️ 主图为空，提交前重传…');
    try{
      const _doc=await c.send('DOM.getDocument',{depth:3});
      let _qi=null;
      for(const _sel of ['[class*="MaterialModalButton"] input[type="file"][accept*="image"]','[class*="uploadImgEnter"] input[type="file"][accept*="image"]']){
        const _q=await c.send('DOM.querySelector',{nodeId:_doc.root.nodeId, selector:_sel});
        if(_q&&_q.nodeId){ _qi=_q; break; }
      }
      if(_qi&&_qi.nodeId){ await c.send('DOM.setFileInputFiles',{nodeId:_qi.nodeId, files:cfg.images.slice(0,10)}); await sleep(8000); log('  主图重传完成'); }
    }catch(e){ log('  主图重传异常:', e.message); }
  }
  if((!(_imgStat&&_imgStat.detail)) && (cfg.detailImages||[]).length){
    log('  ⚠️ 详情图为空，提交前重传…');
    try{
      const _doc=await c.send('DOM.getDocument',{depth:3});
      const _qi=await c.send('DOM.querySelector',{nodeId:_doc.root.nodeId, selector:'[class*="quick_decoration"] input[type="file"][accept*="image"]'});
      if(_qi&&_qi.nodeId){ await c.send('DOM.setFileInputFiles',{nodeId:_qi.nodeId, files:cfg.detailImages}); await sleep(8000); log('  详情图重传完成'); }
    }catch(e){ log('  详情图重传异常:', e.message); }
  }
  const submit=await ev(c,`(()=>{const btn=[...document.querySelectorAll('button')].find(b=>(b.textContent||'').trim().includes('提交并上架'));if(btn){btn.scrollIntoView({block:'center'});btn.click();return 'ok';}return 'no submit btn'})()`);
  log('  提交按钮:', submit);
  if(submit==='ok'){
    let finalUrl=''; let successFlag=false; let failReason=''; let failCount=0;
    for(let i=0;i<120;i++){
      await sleep(1000);
      finalUrl=await ev(c,'location.href');
      // 成功：跳 success 页 / 商品列表页 / 离开编辑页（提交生效后 URL 会跳离 goods_add/index）
      if(/goods_add\/success/.test(finalUrl) || /\/goods\/list/.test(finalUrl) || !/goods_add\/index/.test(finalUrl)){ successFlag=true; break; }
      // 失败：只匹配「明确的拦截性错误」，且需连续 3 次（3 秒）出现才判定，
      // 避免提交成功前的瞬时引导提示（task_79）误判为失败（= 假失败导致重复上架）。
      const t=await ev(c,'document.body.innerText');
      if(t && /必须支持假一赔十|请输入第\d+行|不能为空|请先(选择|填写|上传|设置)/.test(t)){
        failCount++;
        if(failCount>=3){
          failReason=(t.match(/(必须支持假一赔十[^\n]*|请输入第\d+行[^\n]*|[^\n]*(?:不能为空|请先(?:选择|填写|上传|设置))[^\n]*)/)||[''])[0].slice(0,80);
          break;
        }
      } else {
        failCount=0;
      }
    }
    log('  提交结果 URL:', finalUrl);
    if(successFlag){ const m=finalUrl.match(/goods_id=(\d+)/); log('✅ 已提交待审核，商品ID:', m?m[1]:'未知'); log('RESULT_SUBMITTED goods_id='+(m?m[1]:'')); }
    else if(failReason){ log('❌ 提交被拦截：' + failReason); log('RESULT_FAILED ' + failReason); }
    else { log('⚠️ 提交后 120 秒未跳转成功页且无明确错误，按已提交处理（待 verify 回查确认）'); log('RESULT_SUBMITTED goods_id='+((finalUrl.match(/goods_id=(\d+)/)||[])[1]||'')); }
  } else {
    log('⚠️ 未找到提交按钮，请人工检查页面');
  }

  // 保留 tab 供人工查看，不关闭
  c.ws.close();
  // 显式退出：Node 原生 WebSocket close() 后底层 socket 可能残留，进程挂起会导致 subprocess 300s 超时误判「执行超时」
  process.exit(0);
})().catch(e=>{console.error('FATAL',e);process.exit(1)});
