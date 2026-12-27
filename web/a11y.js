// 顶栏在放大文字或窄屏上可以自然换行。管理页和菜单始终从实测边缘开始。
(() => {
  const header=document.querySelector('.topbar');
  if(!header||!window.ResizeObserver)return;
  const root=document.documentElement;
  const update=()=>{
    const height=Math.ceil(header.getBoundingClientRect().height);
    const value=height&&!root.hasAttribute('data-tv-layout')?height+'px':'';
    if(root.style.getPropertyValue('--ak-head')!==value)root.style.setProperty('--ak-head',value);
  };
  new ResizeObserver(update).observe(header);
  update();
})();
// 字体放大可改变播放菜单尺寸，即使窗口宽高没有变也要重新计算避让位置。
window.watchPlayerMenuSize=position=>{
  const menu=document.getElementById('qualityMenu');
  if(!menu||!window.ResizeObserver)return;
  new ResizeObserver(()=>{
    if(!menu.classList.contains('hidden')&&!window.AikanTV?.enabled())position();
  }).observe(menu);
};
