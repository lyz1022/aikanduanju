package cn.aikanduanju.tv;

import android.view.*;
import android.widget.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.focus;

// All confirmation dialogs are modal, start on cancel and restore their caller on dismissal.
final class TvDialog {
    private static final int PAPER=Ui.INK, DARK=Ui.BG;
    private final Ui ui;
    private TvDialog(MainActivity a){ui=a.ui;}
    static void show(MainActivity a,FrameLayout page,View fallback,String heading,String copy,String note,String confirm,Runnable accept){
        new TvDialog(a).dialog(a,page,fallback,heading,copy,note,confirm,accept,false,"取消");
    }
    static void keep(MainActivity a,FrameLayout root,View card,String title,String copy,String confirm,Runnable accept){
        new TvDialog(a).dialog(a,root,card,title,copy,"",confirm,accept,false,"保留");
    }
    static void exit(MainActivity a,FrameLayout root,View fallback){
        boolean members=a.station.television;
        new TvDialog(a).dialog(a,root,fallback,"退出观看？",
            members?"切换成员或退出应用后，下次观看需要重新登录。":"确定要退出爱看短剧吗？",
            "",members?"切换成员":"退出应用",members?a::switchAccount:a::finishAndRemoveTask,
            false,"取消",members?a::finishAndRemoveTask:null);
    }
    static void remoteHelp(MainActivity a,FrameLayout page,View fallback){
        String hint="长按确定可在片库续看、在精选看详情、在收藏中整理。\n接着看按住确定，进度条满后移除，提前松开取消。";
        new TvDialog(a).dialog(a,page,fallback,"遥控器操作","",hint,null,null,true,"返回");
    }
    private void dialog(MainActivity a,FrameLayout page,View fallback,String heading,String copy,String note,String confirm,Runnable accept,boolean help,String dismissText){
        dialog(a,page,fallback,heading,copy,note,confirm,accept,help,dismissText,null);
    }
    private void dialog(MainActivity a,FrameLayout page,View fallback,String heading,String copy,String note,String confirm,Runnable accept,boolean help,String dismissText,Runnable extra){
        Runnable leave=a.backAction();
        View origin=page.findFocus();
        int oldFocus=page.getDescendantFocusability(), oldAccess=page.getImportantForAccessibility();
        page.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        page.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        FrameLayout cover=ui.layer(Ui.SCRIM);
        Runnable dismiss=()->{
            ui.stage.removeView(cover);
            page.setDescendantFocusability(oldFocus);
            page.setImportantForAccessibility(oldAccess);
            a.backAction(leave);
            focus(origin!=null?origin:fallback);
        };
        a.backAction(dismiss);
        cover.setOnClickListener(v->dismiss.run());
        boolean compact=!help&&confirm==null&&note.isEmpty()&&!copy.contains("\n");
        int height=help?420:compact?184:note.isEmpty()?232:304;
        FrameLayout card=ui.put(cover,new FrameLayout(a),259,(540-height)/2,442,height);
        card.setClickable(true);
        card.setBackground(ui.dialogSurface());
        ui.label(card,heading,34,26,374,35,21,PAPER,true);
        if(help){
            String[][] table={{"方向键","移动焦点，片库首排按 ↑ 进入分类"},{"确定","打开选项，播放时暂停或继续"},
                {"播放时 ↓","聚焦选集，按确定展开"},{"播放时 ↑","聚焦设置，按确定展开"},
                {"播放时 ← / →","短按跳 15 秒，长按匀速移动"},
                {"长按定位","松开跳转，按返回取消"},
                {"菜单键","展开或收起设置，可定时停播"},{"返回","关闭当前菜单，逐层返回"}};
            for(int i=0;i<table.length;i++){
                int y=62+29*i;
                TextView key=ui.label(card,table[i][0],32,y,102,27,14,PAPER,true);
                key.setGravity(Gravity.CENTER);key.setBackground(ui.box(0x21ffffff,0,5));
                ui.label(card,table[i][1],147,y,270,27,15,0xffe0e2ee,false);
            }
        }else{
            TextView body=ui.label(card,copy,34,compact?67:73,374,compact?34:note.isEmpty()?84:109,16,0xffe0e2ee,false);
            body.setGravity(Gravity.TOP|Gravity.START);body.setMaxLines(compact?1:note.isEmpty()?3:4);body.setLineSpacing(ui.u(5),1);
        }
        if(!note.isEmpty())ui.label(card,note,34,height-123,374,43,14,Ui.MUTED,false).setMaxLines(2);
        TextView cancel=button(card,confirm==null?"返回":dismissText,confirm==null?312:extra!=null?34:156,height-67,96,dismiss);
        if(extra!=null){
            TextView change=button(card,confirm,141,height-67,128,accept);
            TextView exit=button(card,"退出应用",280,height-67,128,extra);
            cancel.setOnKeyListener((v,k,e)->modalKey(k,e,KEYCODE_DPAD_RIGHT,change));
            change.setOnKeyListener((v,k,e)->modalKey(k,e,k==KEYCODE_DPAD_LEFT?KEYCODE_DPAD_LEFT:KEYCODE_DPAD_RIGHT,
                k==KEYCODE_DPAD_LEFT?cancel:exit));
            exit.setOnKeyListener((v,k,e)->modalKey(k,e,KEYCODE_DPAD_LEFT,change));
        }else if(confirm!=null){
            TextView yes=button(card,confirm,266,height-67,142,"保留".equals(dismissText)?()->{dismiss.run();accept.run();}:accept);
            cancel.setOnKeyListener((v,k,e)->modalKey(k,e,KEYCODE_DPAD_RIGHT,yes));
            yes.setOnKeyListener((v,k,e)->modalKey(k,e,KEYCODE_DPAD_LEFT,cancel));
        }
        focus(cancel);
    }
    private boolean modalKey(int key,KeyEvent event,int direction,View target){
        if(key<KEYCODE_DPAD_UP||key>KEYCODE_DPAD_RIGHT)return false;
        if(key==direction&&event.getAction()==ACTION_DOWN)focus(target);
        return true;
    }
    private TextView button(FrameLayout card,String title,int x,int y,int w,Runnable run){
        TextView b=ui.button(card,title,x,y,w,38,false,run);
        View.OnFocusChangeListener style=(v,f)->{
            b.setBackground(ui.box(f?PAPER:0x25ffffff,0,19));
            b.setTextColor(f?DARK:PAPER);
        };
        b.setOnFocusChangeListener(style);style.onFocusChange(b,false);
        return b;
    }
}
