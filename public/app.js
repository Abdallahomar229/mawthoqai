(function(){
  var f=document.getElementById('audit-form');
  if(f){
    var pre=new URLSearchParams(location.search).get('brand');if(pre&&f.brand&&!f.brand.value){f.brand.value=pre.slice(0,80);}
    var en=document.documentElement.lang==='en';
    f.addEventListener('submit',function(e){
      e.preventDefault();
      var b=f.querySelector('button[type=submit]'),m=document.getElementById('audit-msg');
      b.disabled=true;var old=b.textContent;b.textContent=en?'Starting your check…':'نبدأ الفحص…';
      fetch('/api/audit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({src:(new URLSearchParams(location.search).get('utm_source')||document.referrer.replace(/^https?:\/\/([^\/]+).*$/,'$1')||'').slice(0,60),brand:f.brand.value,email:f.email.value,site:f.site?f.site.value:'',lang:en?'en':'ar'})})
      .then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})})
      .then(function(x){if(x.ok&&x.j.url){location.href=x.j.url}else{throw new Error(x.j.error||'')}})
      .catch(function(err){b.disabled=false;b.textContent=old;m.style.color='#b91c1c';m.textContent=err.message||(en?'Something went wrong. Try again.':'حدث خطأ، حاول مرة أخرى.')});
    });
  }
  var rf=document.querySelector('form.refine');
  if(rf){rf.addEventListener('submit',function(e){e.preventDefault();var d=rf.dataset,m=rf.parentNode.querySelector('.refine-msg'),b=rf.querySelector('button');b.disabled=true;
    fetch('/api/audit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({brand:d.brand,email:d.email,site:d.site,lang:d.lang,niche:rf.niche.value,src:'refine'})})
    .then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(x){if(x.ok&&x.j.url){location.href=x.j.url}else{throw new Error(x.j.error||'')}})
    .catch(function(err){b.disabled=false;m.style.color='#b91c1c';m.textContent=err.message||(d.lang==='en'?'Something went wrong. Try again.':'حدث خطأ، حاول مرة أخرى.')});});}
  var p=document.querySelector('[data-poll]');
  if(p){setTimeout(function(){location.reload()},(+p.getAttribute('data-poll')||6)*1000)}
  var ms=document.getElementById('m-sticky'),hero=document.getElementById('audit-form');
  if(ms&&hero&&'IntersectionObserver' in window){
    var foot=document.querySelector('footer');var heroVis=true,footVis=false;
    var upd=function(){ms.classList.toggle('on',!heroVis&&!footVis)};
    new IntersectionObserver(function(e){heroVis=e[0].isIntersecting;upd()}).observe(hero);
    if(foot)new IntersectionObserver(function(e){footVis=e[0].isIntersecting;upd()}).observe(foot);
    ms.addEventListener('click',function(){setTimeout(function(){var b=document.getElementById('brand');if(b)b.focus({preventScroll:true})},450)});
  }
  if(window.matchMedia&&matchMedia('(max-width:760px)').matches){var fq=document.querySelectorAll('.faq-item');for(var k=1;k<fq.length;k++)fq[k].removeAttribute('open')}
  var qa=document.querySelector('textarea[data-max]'),qc=document.querySelector('.q-count');
  if(qa&&qc){var en2=document.documentElement.lang==='en',mx=+qa.getAttribute('data-max');
    var qu=function(){var n=qa.value.split('\n').filter(function(x){return x.trim()}).length;qc.textContent=en2?(n+' of '+mx+' questions'+(n>mx?' — only the first '+mx+' are saved':'')):(n+' من '+mx+' أسئلة'+(n>mx?' — نحفظ أول '+mx+' فقط':''));qc.classList.toggle('over',n>mx)};
    qa.addEventListener('input',qu);qu();}
})();
