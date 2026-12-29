package cn.aikanduanju.tv;

import android.graphics.Canvas;
import android.graphics.Paint;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.*;
import android.widget.*;
import java.util.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;

// V1.4 member panel, measured on the same 960 × 540 canvas as the channel header.
final class MemberSettings {
    private static final int PAPER=INK, SOFT=MUTED, DARK=BG;
    private static final int LIST_X=401, LIST_Y=102, LIST_W=509;
    private final LibraryView host;
    private final MainActivity a;
    private final Ui ui;
    private final Directory member;
    private final String name;
    private final List<View> rows=new ArrayList<>();
    private FrameLayout page;
    private Runnable leave;
    private enum Entry { MEMBER, MOTION, SITE }

    MemberSettings(LibraryView host){
        this.host=host;a=host.a;ui=host.ui;member=host.account;
        String user=member.name.trim();
        name=user.isEmpty()?"访客":user;
    }

    void show(){main(Entry.MEMBER);}
    private void main(Entry focus){
        begin("成员与设置",host::returnFromSettings);
        View first=row("切换成员",name,true,this::switchMember);
        row("遥控器操作","按键说明",true,this::help);
        View motion=row("减少动态效果",ui.reducedMotion()?"已开启":"已关闭",false,()->{
            ui.reducedMotion(!ui.reducedMotion());
            main(Entry.MOTION);
        });
        View siteEntry=row(siteTitle(),"",true,this::site);
        row("关于爱看短剧","V"+BuildConfig.VERSION_NAME,true,this::about);
        row("返回","",false,leave);
        select(focus==Entry.SITE?siteEntry:focus==Entry.MOTION?motion:first);
    }
    private String siteTitle(){return member.mayConfirm?"站点与权限":"站点管理";}
    void site(){
        begin(siteTitle(),()->main(Entry.SITE));
        if(member.mayConfirm)row("成人内容",member.adult?"本次已确认":"已隐藏",true,this::visibility);
        row("更换站点","",true,()->dialog("更换站点",
            "更换后将退出当前成员，需要在新站点重新登录。",
            "当前站点  "+a.station.address(),"更换站点",()->a.changeSite(false)));
        row("退出并忘记连接","",true,()->dialog("退出并忘记连接",
            "将退出当前账号，并清除此电视保存的站点、成员选择、搜索、题材偏好和访客记录。",
            "站点上的账号、片库和观看记录会保留。","退出并忘记",()->a.changeSite(true)));
        row("返回","",false,leave);
        TextView address=ui.label(page,a.station.address(),LIST_X+13,LIST_Y+rows.size()*50+12,LIST_W-26,55,14,SOFT,false);
        address.setGravity(Gravity.CENTER_HORIZONTAL|Gravity.TOP);
        address.setMaxLines(2);
        select(rows.get(0));
    }
    private void switchMember(){
        dialog("切换成员","将退出当前成员「"+name+"」，返回选人页。",
            a.station.television?"再次登录时需要输入成员的六位数字密码。":"切换后需要重新登录。",
            "切换成员",a::switchAccount);
    }
    private void visibility(){
        if(!member.mayConfirm)return;
        if(member.adult){
            dialog("隐藏成人内容","确认在这台电视上隐藏成人内容？",
                "再次显示时需要重新确认年龄。","隐藏",()->a.setMemberVisibility(false));
        }else{
            dialog("显示成人内容","年满 18 周岁且获得授权的成员可在本次登录期间查看成人内容。",
                "本地片库仍需点击眼睛图标后才会显示。","我已年满 18 岁",()->a.setMemberVisibility(true));
        }
    }
    private void help(){
        TvDialog.remoteHelp(a,page,rows.get(1));
    }
    private void about(){
        dialog("爱看短剧 · 电视版","版本 "+BuildConfig.VERSION_NAME+"（"+BuildConfig.VERSION_CODE+"）",
            "",null,null);
    }

    private static void select(View view){
        if(view.isInTouchMode())view.requestFocusFromTouch();
        else focus(view);
    }
    private void begin(String title,Runnable back){
        leave=back;
        rows.clear();
        page=a.screen(back);
        page.setBackgroundColor(0xff0e1118);
        FrameLayout heading=ui.put(page,new FrameLayout(a),50,28,154,37);
        heading.setFocusable(true);
        heading.setContentDescription(title+"，返回");
        heading.setOnClickListener(v->back.run());
        TextView label=ui.label(heading,title,36,0,117,37,19,PAPER,true);
        Paint ink=new Paint(Paint.ANTI_ALIAS_FLAG);
        ink.setStrokeWidth(ui.u(1.8f));ink.setStrokeCap(Paint.Cap.ROUND);ink.setColor(PAPER);
        View arrow=ui.put(heading,new View(a){
            @Override protected void onDraw(Canvas c){
                float y=getHeight()/2f;
                c.drawLine(ui.u(2),y,ui.u(14),y,ink);
                c.drawLine(ui.u(2),y,ui.u(7),y-ui.u(5),ink);
                c.drawLine(ui.u(2),y,ui.u(7),y+ui.u(5),ink);
            }
        },9,10,16,17);
        heading.setOnFocusChangeListener((v,f)->{
            v.setBackground(ui.box(f?PAPER:0,0,19));
            label.setTextColor(f?DARK:PAPER);ink.setColor(f?DARK:PAPER);arrow.invalidate();
        });
        heading.setOnKeyListener((v,k,e)->{
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            if(e.getAction()==ACTION_DOWN){
                if(k==KEYCODE_DPAD_LEFT)back.run();
                else if(k!=KEYCODE_DPAD_UP)select(rows.get(0));
            }
            return true;
        });
        ui.label(page,"爱看短剧",738,30,172,32,15,SOFT,false).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        ui.put(page,new View(a),50,71,860,1).setBackgroundColor(0x21ffffff);
        if(a.station.television&&a.avatarResource!=0){
            ImageView avatar=ui.put(page,new ImageView(a),70,140,79,79);
            avatar.setScaleType(ImageView.ScaleType.CENTER_CROP);
            avatar.setBackground(ui.box(PANEL,0,40));avatar.setClipToOutline(true);
            avatar.setImageResource(a.avatarResource);
        }else{
            TextView avatar=ui.label(page,name.substring(0,name.offsetByCodePoints(0,1)),70,140,79,79,32,PAPER,true);
            avatar.setGravity(Gravity.CENTER);avatar.setBackground(ui.box(0xff903930,0,40));
        }
        ui.label(page,name,70,234,290,43,26,PAPER,true);
        String role=a.station.television?"电视账号":a.station.user.isEmpty()?"访客":"个人账号";
        ui.label(page,role+"　·　观看记录 "+host.historySize()+" 部",70,281,305,29,15,SOFT,false);
    }

    private TextView text(LinearLayout parent,String value,int size,int max,int color,boolean bold){
        TextView label=new TextView(a);
        label.setSingleLine(true);label.setEllipsize(TextUtils.TruncateAt.END);
        label.setMaxWidth(ui.u(max));label.setIncludeFontPadding(false);
        label.setText(value);label.setTextSize(TypedValue.COMPLEX_UNIT_PX,ui.u(size));label.setTextColor(color);
        if(bold)label.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        parent.addView(label,new LinearLayout.LayoutParams(-2,-2));
        return label;
    }
    private View row(String title,String value,boolean opens,Runnable action){
        int i=rows.size(),top=LIST_Y+Math.round(i*49.5f),h=LIST_Y+Math.round((i+1)*49.5f)-top;
        ui.put(page,new View(a),LIST_X+4,top+h-1,LIST_W-8,1).setBackgroundColor(0x0fffffff);
        LinearLayout item=ui.put(page,new LinearLayout(a),LIST_X,top,LIST_W,h);
        rows.add(item);
        item.setGravity(Gravity.CENTER_VERTICAL);item.setFocusable(true);
        item.setPadding(ui.u(18),0,ui.u(18),0);
        item.setContentDescription(value.isEmpty()?title:title+"，"+value);
        TextView key=text(item,title,17,212,PAPER,true);
        item.addView(new Space(a),new LinearLayout.LayoutParams(0,1,1f));
        TextView detail=text(item,value,15,235,SOFT,false);
        TextView chevron=text(item,opens?"›":"",18,23,SOFT,false);
        chevron.setWidth(ui.u(23));
        chevron.setGravity(Gravity.END);
        item.setOnFocusChangeListener((v,f)->{
            item.setBackground(ui.box(f?PAPER:0,0,6));
            key.setTextColor(f?DARK:PAPER);
            detail.setTextColor(f?0xff484b53:SOFT);
            chevron.setTextColor(f?0xff484b53:SOFT);
        });
        item.setOnClickListener(v->{select(item);action.run();});
        item.setOnKeyListener((v,k,e)->{
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            if(e.getAction()==ACTION_DOWN){
                if(k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN)
                    select(rows.get(Remote.move(i,k==KEYCODE_DPAD_UP?-1:1,rows.size())));
                else if(e.getRepeatCount()==0){
                    if(k==KEYCODE_DPAD_LEFT)leave.run();
                    else if(opens)action.run();
                }
            }
            return true;
        });
        return item;
    }

    private void dialog(String heading,String copy,String note,String confirm,Runnable accept){
        TvDialog.show(a,page,rows.get(0),heading,copy,note,confirm,accept);
    }
}
