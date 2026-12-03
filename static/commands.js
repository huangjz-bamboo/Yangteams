import {$, button} from './ui.js';
import {t} from './i18n.js';

const menu=$('#commands');
let anchor=null;

function commands(scope,state){
    if(scope==='global')return [
        ['space-actions','创建或加入社区','join'],
        ['preferences','偏好设置','globe'],
        ['modules','预留模块','grid']
    ];
    if(scope==='chat')return [['chat-members','聊天成员','people']];
    const items=[['announce','发布公告','meg'],['members','社区成员','people'],['about','社区资料','post']];
    if(state.detail.space.owner===state.home.user?.id)items.push(['new-channel','添加频道','plus']);
    return items;
}

export function closeCommands(restore=false){
    if(!anchor)return;
    const trigger=anchor;
    anchor=null;
    menu.hidden=true;
    trigger.setAttribute('aria-expanded','false');
    if(restore)trigger.focus();
}

export function openCommands(trigger,state){
    const toggle=trigger===anchor;
    closeCommands(toggle);
    if(toggle)return;
    anchor=trigger;
    menu.innerHTML=commands(trigger.dataset.scope,state).map(([action,label,symbol])=>
        button(action,t(label),symbol,'','role="menuitem" tabindex="-1"')).join('');
    menu.setAttribute('aria-labelledby',trigger.id);
    menu.hidden=false;
    const bounds=trigger.getBoundingClientRect();
    const left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,bounds.right-menu.offsetWidth));
    const top=bounds.bottom+4+menu.offsetHeight<=innerHeight?bounds.bottom+4:Math.max(8,bounds.top-menu.offsetHeight-4);
    menu.style.left=left+'px';
    menu.style.top=top+'px';
    trigger.setAttribute('aria-expanded','true');
    menu.firstElementChild.focus();
}

menu.addEventListener('keydown',e=>{
    const items=[...menu.children], index=items.indexOf(document.activeElement);
    if(e.key==='Escape'){e.preventDefault();closeCommands(true);return;}
    if(e.key==='Tab'){closeCommands(true);return;}
    const next={ArrowDown:(index+1)%items.length,ArrowUp:(index+items.length-1)%items.length,Home:0,End:items.length-1}[e.key];
    if(next!==undefined){e.preventDefault();items[next].focus();}
});
document.addEventListener('pointerdown',e=>{
    if(anchor && !menu.contains(e.target) && !anchor.contains(e.target))closeCommands();
});
window.addEventListener('resize',()=>closeCommands(true));
document.addEventListener('scroll',e=>{if(anchor && !menu.contains(e.target))closeCommands(true);},true);
