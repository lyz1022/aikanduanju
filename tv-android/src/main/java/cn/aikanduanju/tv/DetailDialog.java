package cn.aikanduanju.tv;

import android.text.Layout;
import android.util.TypedValue;
import android.view.*;
import android.widget.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.DetailCursor.*;
import static cn.aikanduanju.tv.DetailView.activate;
import static cn.aikanduanju.tv.Ui.*;

// The directory remains mounted under each dialog. Keep both the remote and
// accessibility focus inside it until the active control is restored.
final class DetailDialog {
    private final DetailView view;
    private final DetailCursor cursor;
    private final Ui ui;
    private final MainActivity a;
    private final int oldFocus, oldAccess;
    private final FrameLayout cover;
    private final Remote.PageMemory window=new Remote.PageMemory();
    private boolean ranges;
    private int count, current, columns, batch, start, index, origin;
    private String digits="";
    private TextView preview, hint;
    private View[] options;

    DetailDialog(DetailView view){
        view.dialogOpen=true;
        this.view=view;cursor=view.cursor;ui=view.ui;a=view.a;
        oldFocus=view.root.getDescendantFocusability();
        oldAccess=view.root.getImportantForAccessibility();
        view.root.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        view.root.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        cover=ui.layer(SCRIM);
        cover.setOnClickListener(v->dismiss());
        cover.setFocusable(false);
        a.backAction(()->{
            if(digits.isEmpty())dismiss();
            else typed(EpisodePages.erase(digits));
        });
    }
    private void dismiss(){
        ui.stage.removeView(cover);
        view.root.setDescendantFocusability(oldFocus);
        view.root.setImportantForAccessibility(oldAccess);
        a.backAction(view.leave);
        view.refocus();
        view.dialogOpen=false;
        a.main.post(view::applySupplement);
    }
    private FrameLayout panel(int width,int height){
        cover.removeAllViews();
        FrameLayout card=ui.put(cover,new FrameLayout(a),(960-width)/2,(540-height)/2,width,height);
        card.setClickable(true);
        card.setFocusable(false);
        card.setBackground(ui.dialogSurface());
        return card;
    }
    void synopsis(String description){
        FrameLayout card=panel(670,388);
        ui.headline(card,view.show.titleFor(cursor.season)+"  ·  第 "+cursor.season.number+" 季",36,23,598,51,24);
        ui.put(card,new View(a),36,88,598,1).setBackgroundColor(0x39ffffff);
        ScrollView body=ui.put(card,new ScrollView(a),36,109,582,188);
        body.setVerticalScrollBarEnabled(false);
        body.setOverScrollMode(View.OVER_SCROLL_NEVER);
        body.setFocusable(true);
        TextView copy=new TextView(a);
        String text=description.contains("\n")?description:description.replaceAll("([。！？][”」]?)(?=[一-鿿])","$1\n");
        copy.setText(text.replaceAll("\\n+","\n\n"));
        copy.setTextColor(INK);
        copy.setLineSpacing(ui.u(5),1);
        copy.setTextSize(TypedValue.COMPLEX_UNIT_PX,ui.u(18));
        body.addView(copy);
        View track=ui.put(card,new View(a),637,109,3,188);
        track.setBackgroundColor(0x28ffffff);
        View thumb=ui.put(card,new View(a),637,109,3,188);
        thumb.setBackgroundColor(INK);
        thumb.setPivotY(0);
        hint=ui.label(card,"",36,321,598,38,15,MUTED,false);
        Runnable measure=()->{
            int h=body.getHeight(),total=copy.getHeight(),y=body.getScrollY();
            if(h==0||total==0)return;
            boolean scroll=total>h;
            track.setVisibility(scroll?View.VISIBLE:View.GONE);
            thumb.setVisibility(scroll?View.VISIBLE:View.GONE);
            thumb.setScaleY((float)h/total);
            thumb.setTranslationY((float)y*h/total);
            String help=!scroll?"":y>=total-h?"上键回看   ·   ":"上下滚动   ·   翻页键翻页   ·   ";
            hint.setText(a.getString(R.string.tv_summary_keys,help));
        };
        body.setOnScrollChangeListener((v,x,y,oldX,oldY)->measure.run());
        body.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->measure.run());
        body.setOnKeyListener((v,key,event)->{
            boolean down=event.getAction()==ACTION_DOWN;
            switch(key){
                case KEYCODE_DPAD_CENTER:case KEYCODE_ENTER:case KEYCODE_NUMPAD_ENTER:case KEYCODE_SPACE:
                    if(!down&&!event.isCanceled())dismiss();
                    return true;
                case KEYCODE_DPAD_LEFT:case KEYCODE_DPAD_RIGHT:return true;
                case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:
                    if(down)body.scrollBy(0,key==KEYCODE_PAGE_UP?-body.getHeight():body.getHeight());
                    return true;
                case KEYCODE_DPAD_UP:case KEYCODE_DPAD_DOWN:
                    if(down)paragraph(body,copy,key==KEYCODE_DPAD_DOWN);
                    return true;
                default:return false;
            }
        });
        activate(body);
    }
    private void paragraph(ScrollView body,TextView copy,boolean down){
        Layout layout=copy.getLayout();
        if(layout==null)return;
        int y=body.getScrollY(),step=body.getHeight()*4/5;
        int target=y+(down?step:-step);
        for(int i=0;i<layout.getLineCount();i++){
            int start=layout.getLineStart(i);
            if(start>0&&copy.getText().charAt(start-1)!='\n'||layout.getLineEnd(i)<=start+1)continue;
            int top=layout.getLineTop(i);
            if(down&&top>y){target=Math.min(target,top);break;}
            if(!down&&top<y)target=Math.max(target,top);
        }
        body.scrollTo(0,target);
    }

    void seasons(){
        count=view.show.seasons.size();columns=5;batch=20;
        current=view.show.seasons.indexOf(cursor.season);
        picker(current);
    }
    void ranges(){
        ranges=true;count=cursor.pages();columns=6;batch=36;
        current=cursor.page();
        picker(current);
    }
    private void picker(int selected){
        start=selected/batch*batch;
        int visible=Math.min(batch,count-start),cols=Math.min(visible,columns);
        int rows=(visible+columns-1)/columns;
        int width=cols<=2?510:Math.min(886,cols*(ranges?148:170)+64);
        int top=ranges?98:76,dy=ranges?54:68,height=top+rows*dy+53;
        FrameLayout card=panel(width,height);
        String label=ranges?"选择范围":"选择分季";
        ui.label(card,label,30,21,126,36,21,INK,true);
        String info=view.show.titleFor(cursor.season);
        if(ranges)info+="  /  第 "+cursor.season.number+" 季  ·  "+cursor.countFor(cursor.season);
        else if(count>batch)info+="  /  "+(start+1)+"–"+(start+visible)+" / "+count+" 季";
        TextView context=ui.label(card,info,160,23,width-190,32,14,MUTED,false);
        context.setEllipsize(android.text.TextUtils.TruncateAt.START);
        context.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        if(ranges)preview=ui.label(card,"",30,57,width-60,30,16,INK,false);
        hint=ui.label(card,"",30,height-48,width-60,30,14,MUTED,false);
        int step=(width-50)/cols;
        options=new View[visible];
        for(int i=0;i<visible;i++){
            int pos=start+i;
            int x=30+i%columns*step,y=top+i/columns*dy;
            String main,sub;
            if(ranges){
                main="第 "+(pos+1)+" 页";
                sub=cursor.grid.caption(pos);
            }else{
                Library.Season season=view.show.seasons.get(pos);
                main="第 "+season.number+" 季";
                sub=cursor.countFor(season);
            }
            options[i]=option(card,x,y,step-10,dy-9,pos,main,sub);
        }
        select(selected);
    }
    private View option(FrameLayout card,int x,int y,int w,int h,int pos,String main,String sub){
        FrameLayout cell=ui.put(card,new FrameLayout(a),x,y,w,h);
        cell.setFocusable(true);
        cell.setContentDescription(main+"，"+sub+(pos==current?"，当前":""));
        cell.setOnClickListener(v->{
            int chosen=digits.isEmpty()?pos:EpisodePages.page(digits,count);
            if(chosen<0){update();return;}
            dismiss();
            if(ranges)view.choose(chosen);
            else view.choose(view.show.seasons.get(chosen));
        });
        int mid=ranges?23:31;
        TextView title=ui.label(cell,main,3,ranges?1:4,w-6,mid,ranges?15:17,INK,true);
        TextView note=ui.label(cell,sub,3,mid,w-6,h-mid-4,ranges?12:14,MUTED,false);
        title.setGravity(Gravity.CENTER);note.setGravity(Gravity.CENTER);
        View line=ui.put(cell,new View(a),(w-20)/2,h-4,20,2);
        line.setVisibility(pos==current?View.VISIBLE:View.GONE);
        View.OnFocusChangeListener style=(v,f)->{
            cell.setBackground(ui.box(f?INK:0x17ffffff,0,5));
            title.setTextColor(f?BG:INK);note.setTextColor(f?0xff363944:MUTED);
            line.setBackgroundColor(f?BG:INK);
            if(f){index=pos;update();}
        };
        cell.setOnFocusChangeListener(style);
        style.onFocusChange(cell,false);
        cell.setOnKeyListener((v,key,event)->key(key,event));
        return cell;
    }
    private void update(){
        if(!ranges){
            hint.setText(a.getString(R.string.tv_season_keys,count>batch?"   ·   翻页键换组":""));
            return;
        }
        preview.setText(a.getString(R.string.tv_range_label,index+1,cursor.grid.range(index),cursor.grid.playable(index)));
        boolean invalid=!digits.isEmpty()&&EpisodePages.page(digits,count)<0;
        hint.setTextColor(invalid?0xffffbf8f:MUTED);
        if(digits.isEmpty())hint.setText(a.getString(R.string.tv_range_keys,count,count>batch?"   ·   翻页键换组":""));
        else if(invalid)hint.setText(a.getString(R.string.tv_range_invalid,digits,count));
        else hint.setText(a.getString(R.string.tv_range_number,digits,count));
    }
    private void select(int selected){
        if(selected<start||selected>=start+options.length){picker(selected);return;}
        index=selected;
        activate(options[selected-start]);
        update();
    }
    private void typed(String value){
        if(digits.isEmpty())origin=index;
        digits=value;
        int target=EpisodePages.page(digits,count);
        select(digits.isEmpty()?origin:target>=0?target:index);
    }
    private boolean key(int code,KeyEvent event){
        int digit=code>=KEYCODE_0&&code<=KEYCODE_9?code-KEYCODE_0:
            code>=KEYCODE_NUMPAD_0&&code<=KEYCODE_NUMPAD_9?code-KEYCODE_NUMPAD_0:-1;
        if(ranges&&digit>=0){
            if(event.getAction()==ACTION_DOWN&&event.getRepeatCount()==0)
                typed(EpisodePages.append(digits,digit,count));
            return true;
        }
        int target;
        switch(code){
            case KEYCODE_DPAD_LEFT:target=move(index,-1,count,batch);break;
            case KEYCODE_DPAD_RIGHT:target=move(index,1,count,batch);break;
            case KEYCODE_DPAD_UP:target=move(index,-columns,count,batch);break;
            case KEYCODE_DPAD_DOWN:target=move(index,columns,count,batch);break;
            case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:
                if(event.getAction()!=ACTION_DOWN)return true;
                target=window.move(index,code==KEYCODE_PAGE_UP?-1:1,count,batch);break;
            default:return false;
        }
        if(event.getAction()==ACTION_DOWN){digits="";select(target);}
        return true;
    }
}
