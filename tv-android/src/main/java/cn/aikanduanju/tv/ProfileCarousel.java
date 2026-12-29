package cn.aikanduanju.tv;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.drawable.GradientDrawable;
import android.view.*;
import android.view.animation.DecelerateInterpolator;
import android.widget.*;
import java.util.List;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.ProfileArc.*;
import static cn.aikanduanju.tv.Ui.*;

// One focus destination on the remote. The portraits remain separate pointer targets.
final class ProfileCarousel extends FrameLayout {
    interface Selection { void select(int index,boolean confirm); }
    private static final int TOP=113;
    private static final ColorMatrixColorFilter[] TONES=buildTones();
    private static ColorMatrixColorFilter[] buildTones(){
        // Index zero intentionally has no filter. Keep text and the focus ring untinted.
        ColorMatrixColorFilter[] tones=new ColorMatrixColorFilter[SHADES+1];
        ColorMatrix matrix=new ColorMatrix();
        for(int i=1;i<=SHADES;i++){
            float depth=(float)i/SHADES;
            matrix.setSaturation(1f-.46f*depth);
            float mix=.13f*depth;
            float[] values=matrix.getArray();
            for(int row=0;row<3;row++){
                for(int col=0;col<3;col++)values[row*5+col]*=1f-mix;
                values[row*5+4]=226*mix;
            }
            tones[i]=new ColorMatrixColorFilter(matrix);
        }
        return tones;
    }
    private Ui ui;
    private List<UserSelect.Account> accounts;
    private Selection action;
    private View below;
    private Tile[] tiles;
    private int count;
    private final int slop;
    private GradientDrawable ring,resting;
    private final ValueAnimator motion=new ValueAnimator();
    private float position,downX,dragStart;
    private int target;
    private long lastWheel;
    private boolean dragging;
    private TextView counter;

    public ProfileCarousel(Context context){
        super(context);
        slop=ViewConfiguration.get(context).getScaledTouchSlop();
    }

    void attach(FrameLayout root,Ui ui,List<UserSelect.Account> users,int initial,View below,Selection action){
        this.ui=ui;this.accounts=users;this.action=action;this.below=below;
        this.count=users.size();
        position=target=initial;
        ring=ui.box(0xff162036,INK,FACE);
        resting=ui.box(0xff162036,0x608da7d4,FACE);
        // Focus belongs to the selected avatar, never to the full-width track.
        if(android.os.Build.VERSION.SDK_INT>=26)setDefaultFocusHighlightEnabled(false);
        setFocusable(true);
        setClickable(true);
        setFocusableInTouchMode(true);
        setDescendantFocusability(FOCUS_BLOCK_DESCENDANTS);
        setClipChildren(false);
        GradientDrawable light=new GradientDrawable();
        light.setGradientType(GradientDrawable.RADIAL_GRADIENT);
        light.setGradientCenter(.5f,(CENTER_Y-TOP)/290f);
        light.setGradientRadius(ui.u(116));
        light.setColors(new int[]{0x347fa7ef,0x1c79a4fc,0x0079a4fc});
        setBackground(light);
        setOnFocusChangeListener((v,active)->render());
        tiles=new Tile[slots(count)];
        for(int n=0;n<tiles.length;n++)tiles[n]=new Tile();
        counter=ui.label(this,"",390,372-TOP,180,24,14,MUTED,false);
        counter.setGravity(Gravity.CENTER);
        if(count>1){
            arrow("‹","上一个账号",-1);
            arrow("›","下一个账号",1);
        }
        motion.setInterpolator(new DecelerateInterpolator(1.45f));
        motion.addUpdateListener(anim->{position=(float)anim.getAnimatedValue();render();});
        updateIdentity();
        render();
        ui.put(root,this,0,TOP,960,290);
    }
    private void arrow(String glyph,String label,int delta){
        TextView v=ui.label(this,glyph,MIDDLE+delta*58-22,360-TOP,44,46,26,MUTED,false);
        v.setContentDescription(label);
        v.setGravity(Gravity.CENTER);
        v.setOnClickListener(view->move(delta,false));
        v.setFocusable(false);
    }
    private final class Tile {
        final FrameLayout head;
        final ImageView image;
        final TextView label;
        int index=-1,logical,tone=-1;
        Tile(){
            Context a=getContext();
            head=ui.put(ProfileCarousel.this,new FrameLayout(a),0,0,FACE,FACE);
            image=ui.put(head,new ImageView(a),6,6,FACE-12,FACE-12);
            image.setScaleType(ImageView.ScaleType.CENTER_CROP);
            image.setBackground(ui.box(0xff263355,0,FACE));
            image.setClipToOutline(true);
            label=ui.label(ProfileCarousel.this,"",0,0,132,34,21,INK,true);
            label.setGravity(Gravity.CENTER);
            label.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            View.OnClickListener click=v->{
                if(Math.abs(logical-position)>.48f || logical!=target)move(logical-target,false);
                else ProfileCarousel.this.performClick();
            };
            head.setOnClickListener(click);label.setOnClickListener(click);
            head.setFocusable(false);label.setFocusable(false);
        }
        void bind(int item){
            logical=item;
            int next=wrap(item,count);
            if(next==index)return;
            index=next;
            UserSelect.Account account=accounts.get(index);
            image.setImageResource(UserSelect.pictureResource(account.avatar));
            label.setText(account.name);
            head.setContentDescription(account.name);
        }
        void place(float offset){
            float alpha=opacity(offset,count);
            int visible=alpha>0.01f?View.VISIBLE:INVISIBLE;
            head.setVisibility(visible);label.setVisibility(visible);
            if(visible!=View.VISIBLE)return;
            float factor=scale(offset);
            int cx=ui.u(x(offset)),cy=ui.u(y(offset)-TOP);
            head.setTranslationX(cx-ui.u(FACE)/2f);
            head.setTranslationY(cy-ui.u(FACE)/2f);
            head.setScaleX(factor);head.setScaleY(factor);
            int nextTone=shade(offset);
            if(tone!=nextTone){
                tone=nextTone;
                image.setColorFilter(TONES[tone]);
            }
            head.setAlpha(alpha);
            boolean central=Math.abs(offset)<.5f;
            head.setSelected(central);
            head.setBackground(central && hasFocus()?ring:central?resting:null);
            float font=.35f+.65f*factor;
            label.setScaleX(font);label.setScaleY(font);
            label.setTranslationX(cx-ui.u(66));
            label.setTranslationY(cy+ui.u((FACE/2f+18f)*factor+5f-17f));
            label.setAlpha(alpha);
            label.setTextColor(central?INK:0xffd4dcef);
        }
    }

    private void updateIdentity(){
        int index=wrap(target,count);
        setContentDescription(accounts.get(index).name);
        if(count>1)counter.setText(getContext().getString(R.string.tv_counter,index+1,count));
        action.select(index,false);
    }
    private void render(){
        int start=first(position,count);
        for(int i=start;i<start+tiles.length;i++){
            Tile t=tiles[wrap(i,tiles.length)];
            t.bind(i);
            t.place(i-position);
        }
    }

    private void move(int delta,boolean repeating){
        if(count<2)return;
        requestFocus();
        motion.cancel();
        target+=delta;
        updateIdentity();
        if(ui.reducedMotion()||Math.abs(position-target)<.002f){
            position=target;render();return;
        }
        motion.setFloatValues(position,target);
        motion.setDuration(repeating?116:Math.min(355,204+Math.round(58*Math.abs(position-target))));
        motion.start();
    }

    @Override public boolean onKeyDown(int key,KeyEvent e){
        if(key==KEYCODE_DPAD_LEFT||key==KEYCODE_DPAD_RIGHT){
            move(key==KEYCODE_DPAD_LEFT?-1:1,e.getRepeatCount()>0);
            return true;
        }
        if(key==KEYCODE_DPAD_DOWN){focus(below);return true;}
        if(key==KEYCODE_DPAD_UP)return true;
        if(accept(key))return true;
        return super.onKeyDown(key,e);
    }
    private static boolean accept(int code){
        return code==KEYCODE_DPAD_CENTER||code==KEYCODE_ENTER||code==KEYCODE_NUMPAD_ENTER;
    }
    @Override public boolean onKeyUp(int key,KeyEvent event){
        if(accept(key)){
            if(!event.isCanceled())performClick();
            return true;
        }
        return super.onKeyUp(key,event);
    }
    @Override public boolean performClick(){
        super.performClick();
        if(motion.isRunning())motion.end();
        action.select(wrap(target,count),true);
        return true;
    }
    @Override public boolean onGenericMotionEvent(MotionEvent event){
        if(count>1 && event.getActionMasked()==MotionEvent.ACTION_SCROLL){
            float x=event.getAxisValue(MotionEvent.AXIS_HSCROLL);
            float delta=x!=0?x:-event.getAxisValue(MotionEvent.AXIS_VSCROLL);
            if(delta!=0&&event.getEventTime()-lastWheel>90){
                lastWheel=event.getEventTime();
                move(delta>0?1:-1,false);
            }
            return true;
        }
        return super.onGenericMotionEvent(event);
    }
    @Override public boolean onInterceptTouchEvent(MotionEvent event){
        if(count<2)return false;
        if(event.getActionMasked()==MotionEvent.ACTION_DOWN){
            dragging=false;
            downX=event.getX();dragStart=position;
        }
        if(event.getActionMasked()==MotionEvent.ACTION_MOVE&&Math.abs(event.getX()-downX)>slop){
            dragging=true;
            motion.cancel();requestFocus();
            return true;
        }
        return false;
    }
    @Override public boolean onTouchEvent(MotionEvent event){
        if(count<2)return super.onTouchEvent(event);
        switch(event.getActionMasked()){
            case MotionEvent.ACTION_DOWN:return true;
            case MotionEvent.ACTION_MOVE:
                if(!dragging&&Math.abs(event.getX()-downX)>slop){dragging=true;motion.cancel();requestFocus();}
                if(dragging){
                    position=dragStart+(downX-event.getX())/ui.u(165);
                    int nearest=Math.round(position);
                    if(nearest!=target){target=nearest;updateIdentity();}
                    render();
                }
                return true;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                if(dragging){dragging=false;move(0,false);}
                else if(event.getActionMasked()==MotionEvent.ACTION_UP && Math.abs(event.getX()-downX)<=slop &&
                    Math.hypot(event.getX()-ui.u(MIDDLE),event.getY()-ui.u(CENTER_Y-TOP))<=ui.u(FACE/2))performClick();
                return true;
            default:return super.onTouchEvent(event);
        }
    }
    @Override protected void onDetachedFromWindow(){
        motion.cancel();super.onDetachedFromWindow();
    }
}
