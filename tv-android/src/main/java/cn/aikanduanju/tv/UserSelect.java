package cn.aikanduanju.tv;

import android.graphics.drawable.GradientDrawable;
import android.os.SystemClock;
import android.view.*;
import android.widget.*;
import java.util.*;
import org.json.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;

final class UserSelect {
    private static final int[] PICTURES={
        R.drawable.ak_avatar_00,R.drawable.ak_avatar_01,R.drawable.ak_avatar_02,
        R.drawable.ak_avatar_03,R.drawable.ak_avatar_04,R.drawable.ak_avatar_05,
        R.drawable.ak_avatar_06,R.drawable.ak_avatar_07,R.drawable.ak_avatar_08,
        R.drawable.ak_avatar_09,R.drawable.ak_avatar_10,R.drawable.ak_avatar_11,
        R.drawable.ak_avatar_12,R.drawable.ak_avatar_13,R.drawable.ak_avatar_14,
        R.drawable.ak_avatar_15,R.drawable.ak_avatar_16,R.drawable.ak_avatar_17,
        R.drawable.ak_avatar_18,R.drawable.ak_avatar_19,R.drawable.ak_avatar_20,
        R.drawable.ak_avatar_21,R.drawable.ak_avatar_22,R.drawable.ak_avatar_23,
        R.drawable.ak_avatar_24,R.drawable.ak_avatar_25,R.drawable.ak_avatar_26,
        R.drawable.ak_avatar_27,R.drawable.ak_avatar_28,R.drawable.ak_avatar_29
    };
    static int pictureResource(int avatar){return PICTURES[avatar];}
    private final MainActivity a;
    private final Ui ui;
    final Station dest;
    private final boolean guest, tvOnly;
    private final List<Account> users=new ArrayList<>();
    private int selected;
    private final StringBuilder input=new StringBuilder(6);
    private TextView[] slots;
    private TextView message;
    private boolean typing;
    private final Map<Integer,Long> pauses=new HashMap<>();
    private long resumeAfter;

    static final class Account {
        final String id,name;
        final int avatar;
        Account(JSONObject row){
            id=row.optString("id");
            name=row.optString("name").trim();
            int p=row.optInt("avatar");
            avatar=p>=0 && p<PICTURES.length?p:0;
        }
    }
    UserSelect(MainActivity a,Station dest,JSONArray list,boolean family,String last,boolean tvOnly){
        this.a=a;ui=a.ui;this.dest=dest;
        for(int i=0;i<list.length();i++){
            JSONObject row=list.optJSONObject(i);
            if(row==null)continue;
            Account item=new Account(row);
            if(item.id.isEmpty() || item.name.isEmpty())continue;
            if(item.id.equals(last))selected=users.size();
            users.add(item);
        }
        this.tvOnly=tvOnly;
        guest=!tvOnly && (family || users.isEmpty());
    }
    private FrameLayout picture(FrameLayout root,int x,int y,int size,Account account){
        FrameLayout box=ui.put(root,new FrameLayout(a),x,y,size,size);
        ImageView iv=ui.put(box,new ImageView(a),0,0,size,size);
        iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
        iv.setBackground(ui.box(0xff263355,0,size));
        iv.setClipToOutline(true);
        iv.setImageResource(PICTURES[account.avatar]);
        return box;
    }
    static void backdrop(Ui ui,FrameLayout root){
        GradientDrawable backdrop=new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            new int[]{0xff263657,0xff162239,0xff0c111e});
        backdrop.setGradientType(GradientDrawable.RADIAL_GRADIENT);
        backdrop.setGradientCenter(.5f,.28f);
        backdrop.setGradientRadius(ui.u(498));
        root.setBackground(backdrop);
    }
    private FrameLayout scene(Runnable back){
        FrameLayout root=a.screen(back);
        backdrop(ui,root);
        ImageView logo=ui.put(root,new ImageView(a),54,34,26,26);
        logo.setImageResource(R.drawable.brand);
        ui.label(root,"爱看短剧",88,32,160,32,19,INK,true);
        TextView host=ui.label(root,dest.address(),400,33,506,32,14,MUTED,false);
        host.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        return root;
    }
    private TextView centered(FrameLayout root,String text,int y,int height,int size,int color) {
        TextView v=ui.label(root,text,54,y,852,height,size,color,true);
        v.setGravity(Gravity.CENTER);
        return v;
    }
    private TextView secondary(FrameLayout root,String label,int x,int w,Runnable action){
        TextView v=ui.button(root,label,x,448,w,43,false,action);
        v.setBackground(ui.box(0x222e4365,0,22));
        v.setTextColor(MUTED);
        v.setOnFocusChangeListener((view,focus)->{
            v.setBackground(ui.box(focus?INK:0x222e4365,0,22));
            v.setTextColor(focus?BG:MUTED);
        });
        return v;
    }
    void choose(){
        typing=false;
        input.setLength(0);
        FrameLayout root=scene(a::finish);
        a.selector=this;
        centered(root,users.isEmpty()?"连接爱看短剧":"谁在看？",72,55,34,INK);
        TextView other=tvOnly?secondary(root,"刷新账号",292,198,()->a.refreshAccounts(dest)):
            secondary(root,guest?"个人账号 / 访客":"个人账号登录",292,198,()->a.personal(dest,guest,this::choose,""));
        TextView site=secondary(root,"更换站点",502,166,()->a.site(dest.address(),null));
        if(users.isEmpty()){
            centered(root,"还没有电视账号",219,49,23,INK);
            centered(root,tvOnly?"请先在网页个人设置中创建电视账号，再刷新账号":"可在网页的账号设置中创建，或使用其他方式登录",275,39,17,MUTED);
            focus(other);
            return;
        }
        ProfileCarousel wheel=new ProfileCarousel(a);
        wheel.attach(root,ui,users,selected,other,(index,confirmed)->{
            selected=index;
            if(confirmed)pin(index,"");
        });
        View.OnKeyListener up=(v,key,e)->{
            if(key!=KEYCODE_DPAD_UP)return false;
            if(e.getAction()==ACTION_DOWN)focus(wheel);
            return true;
        };
        other.setOnKeyListener(up);
        site.setOnKeyListener(up);
        centered(root,users.size()>1?"左右切换账号    ·    确定后输入数字密码":"确定后输入数字密码",399,32,15,MUTED);
        focus(wheel);
    }
    private void pin(int index,String reason) {
        input.setLength(0);
        FrameLayout root=scene(this::erase);
        typing=true;
        a.selector=this;
        selected=index;
        Long paused=pauses.get(index);
        resumeAfter=paused==null?0:paused;
        Account account=users.get(index);
        if(!BuildConfig.DEBUG)a.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        picture(root,442,44,76,account);
        centered(root,account.name,125,34,22,INK);
        centered(root,"请输入 6 位数字密码",161,31,16,MUTED);
        slots=new TextView[6];
        for(int n=0;n<6;n++){
            slots[n]=ui.label(root,"",377+n*36,201,26,18,17,INK,true);
            slots[n].setGravity(Gravity.CENTER);
            slots[n].setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        }
        paint();
        message=centered(root,reason,223,29,15,ACCENT);
        int request=a.request();
        for(int n=0;n<12;n++){
            int digit=(n+1)%11;
            String name=n==9?"退格":n==11?"清空":String.valueOf(digit);
            int k=n;
            TextView cell=ui.button(root,name,332+n%3*102,258+n/3*51,92,43,false,()->{
                if(!typing||!a.current(request))return;
                if(k==9)erase();
                else if(k==11){ input.setLength(0);paint(); }
                else push(digit);
            });
            if(n==4){
                if(cell.isInTouchMode())cell.requestFocusFromTouch();else focus(cell);
            }
        }
        centered(root,"返回键可逐位删除",464,30,14,MUTED);
        if(locked())countdown(a.request());
    }
    private void paint(){
        for(int i=0;i<6;i++) {
            int size=i<input.length()?14:12;
            GradientDrawable bg=ui.box(i<input.length()?INK:0x302c4864,i==input.length()?INK:0xff70829d,9);
            slots[i].setBackground(bg);
            FrameLayout.LayoutParams lp=(FrameLayout.LayoutParams)slots[i].getLayoutParams();
            lp.width=lp.height=ui.u(size);
            lp.leftMargin=ui.dx+ui.u(390+36*i)-lp.width/2;
            lp.topMargin=ui.dy+ui.u(208)-lp.height/2;
            slots[i].setLayoutParams(lp);
        }
    }
    private boolean locked(){return SystemClock.elapsedRealtime()<resumeAfter;}
    private void countdown(int generation){
        if(!a.current(generation)||!typing)return;
        long wait=resumeAfter-SystemClock.elapsedRealtime();
        message.setText(wait>0?"尝试过于频繁，请在 "+((wait+999)/1000)+" 秒后重试":"可以重新输入密码");
        if(wait>0)a.main.postDelayed(()->countdown(generation),1000);
    }
    private void erase(){
        if(input.length()==0)choose();
        else {input.setLength(input.length()-1);paint();}
    }
    boolean key(KeyEvent event){
        if(!typing)return false;
        int key=event.getKeyCode();
        boolean digit=key>=KEYCODE_0 && key<=KEYCODE_9, pad=key>=KEYCODE_NUMPAD_0 && key<=KEYCODE_NUMPAD_9;
        if(!digit && !pad && key!=KEYCODE_DEL)return false;
        if(event.getAction()==ACTION_DOWN && event.getRepeatCount()==0) {
            if(key==KEYCODE_DEL)erase();else push(key-(digit?KEYCODE_0:KEYCODE_NUMPAD_0));
        }
        return true;
    }
    private void push(int digit) {
        if(!typing || locked())return;
        message.setText("");
        input.append(digit);
        paint();
        if(input.length()!=6)return;
        Account user=users.get(selected);
        String password=input.toString();
        input.setLength(0);
        typing=false;
        a.authenticate(dest,user.id,password,PICTURES[user.avatar],error->{
            if(error instanceof Directory.Throttled rate) {
                pauses.put(selected,SystemClock.elapsedRealtime()+rate.seconds*1000);
                pin(selected,"");
            }else if(error instanceof Station.Denied auth) {
                pin(selected,auth.code==401?"数字密码不正确，请重试":"账号已停用或授权已取消");
            }else pin(selected,"暂时无法登录，请检查站点连接");
        },this::choose);
    }
}
