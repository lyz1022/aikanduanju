package cn.aikanduanju.tv;

import android.content.Context;
import android.graphics.*;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.view.View;

/** A passive overlay. Holding a direction never rebuilds or focuses the control bar. */
final class PlayerFeedback extends View {
    private enum Mode { PAUSE, MARK, SEEK, POSITION }
    private final Paint ink=new Paint(Paint.ANTI_ALIAS_FLAG);
    static final int SHADE_TOP=416;
    static GradientDrawable bottomShade(){
        return new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            new int[]{0x0006090e,0xb206090e,0xed06090e});
    }
    private final GradientDrawable bottom=bottomShade();
    private boolean paused;
    private final Runnable dismiss=()->{
        if(paused)mark();else clear();
    };
    private String heading,timing,seekDelta;
    private boolean frameVisible;
    void frameVisible(boolean visible){frameVisible=visible;invalidate();}
    private Mode mode;
    private float start,progress;
    private long previewTenth=-1;

    PlayerFeedback(Context context){
        super(context);
        bottom.setBounds(0,SHADE_TOP,960,540);
        setVisibility(INVISIBLE);
    }
    void paused(boolean value){
        paused=value;
        if(value){
            if(getVisibility()!=VISIBLE)mark();
        }else if(mode==Mode.MARK||mode==Mode.PAUSE)clear();
    }
    private void mark(){show(Mode.MARK,"已暂停","",0,0,0);}
    void clear(){
        removeCallbacks(dismiss);
        previewTenth=-1;
        paused=false;
        setVisibility(INVISIBLE);
    }
    void pause(long position,long duration){
        show(Mode.PAUSE,"已暂停",stamp(position)+"  /  "+(duration>0?stamp(duration):"--:--"),0,position,duration);
        postDelayed(dismiss,1400);
    }
    void preview(long origin,long target,long duration,int direction){
        // Only the pointer moves every frame. Update accessible text and
        // formatted timestamps at the precision displayed to the viewer.
        if(mode==Mode.SEEK&&previewTenth==target/100){
            progress=(float)target/duration;
            invalidate();
            return;
        }
        previewTenth=target/100;
        String action=direction<0?"快退  −":"快进  ＋";
        long delta=Math.abs(target-origin);
        seekDelta=action+seekStamp(delta);
        show(Mode.SEEK,seekStamp(target)+"     "+seekDelta,
            "原位置  "+stamp(origin)+"  /  "+stamp(duration),origin,target,duration);
    }
    void position(long target,long duration){
        show(Mode.POSITION,stamp(target),stamp(duration),0,target,duration);
        postDelayed(dismiss,800);
    }
    static String stamp(long ms){
        long seconds=Math.max(0,ms)/1000;
        return String.format(java.util.Locale.ROOT,"%02d:%02d",seconds/60,seconds%60);
    }
    static String seekStamp(long ms){
        return stamp(ms)+"."+(Math.max(0,ms)/100%10);
    }
    private void show(Mode next,String title,String time,long origin,long position,long duration){
        removeCallbacks(dismiss);
        heading=title;timing=time;mode=next;
        start=duration>0?Math.min(1f,(float)origin/duration):0;
        progress=duration>0?Math.min(1f,(float)position/duration):0;
        setContentDescription(mode==Mode.MARK?heading:heading+"    "+timing+(mode==Mode.SEEK?"    松开跳转，返回取消":""));
        setVisibility(VISIBLE);
        invalidate();
    }
    private void label(Canvas canvas,String value,float x,float y,float size,boolean bold,boolean right){
        ink.setFakeBoldText(bold);
        ink.setTextAlign(right?Paint.Align.RIGHT:Paint.Align.LEFT);
        ink.setTextSize(size);
        ink.setColor(Color.WHITE);
        canvas.drawText(value,x,y,ink);
    }
    @Override protected void onDraw(Canvas c){
        int save=c.save();
        c.scale(getWidth()/960f,getHeight()/540f);
        if(mode==Mode.MARK){
            // Keep the top corner inside TV overscan, leaving the subtitle area clear.
            ink.setColor(0xc20c0e13);
            c.drawRoundRect(52,34,92,70,10,10,ink);
            ink.setColor(Color.WHITE);
            c.drawRoundRect(64,43,70,61,1.5f,1.5f,ink);
            c.drawRoundRect(74,43,80,61,1.5f,1.5f,ink);
            c.restoreToCount(save);
            return;
        }
        bottom.draw(c);
        if(mode==Mode.PAUSE){
            ink.setColor(Color.WHITE);
            c.drawRoundRect(54,478,59,496,1,1,ink);
            c.drawRoundRect(63,478,68,496,1,1,ink);
            label(c,heading,79,495,19,true,false);
        }else{
            label(c,mode==Mode.SEEK&&frameVisible?seekDelta:heading,54,495,20,true,false);
            if(mode==Mode.SEEK)label(c,"松开跳转  ·  返回取消",380,494,14,false,false);
        }
        label(c,timing,906,494,16,false,true);
        float x=54,w=852,y=503;
        ink.setColor(0x65ffffff);c.drawRoundRect(x,y,x+w,y+3,1.5f,1.5f,ink);
        ink.setColor(0xffed493f);c.drawRoundRect(x,y,x+w*progress,y+3,1.5f,1.5f,ink);
        if(mode==Mode.SEEK){
            ink.setColor(0xccffffff);c.drawRect(x+w*start-1,y-6,x+w*start+1,y+9,ink);
            ink.setColor(Color.WHITE);c.drawCircle(x+w*progress,y+1.5f,5,ink);
        }
        c.restoreToCount(save);
    }

    // Fit, crop, horizontal stretch, and natural size at a common 24-unit scale.
    static final class ModeIcon extends Drawable {
        private final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG);
        private final int mode;
        ModeIcon(int mode){
            this.mode=mode;
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeWidth(1.9f);
        }
        @Override public void draw(Canvas c){
            int save=c.save();
            Rect b=getBounds();
            c.translate(b.left,b.top);c.scale(b.width()/24f,b.height()/24f);
            if(mode==0)c.drawRoundRect(2,5,22,19,2,2,paint);
            if(mode==1){
                for(int i=0;i<4;i++){
                    c.drawLine(3,8,3,3,paint);c.drawLine(3,3,8,3,paint);
                    c.drawLine(3,3,9,9,paint);c.rotate(90,12,12);
                }
            }
            if(mode==2){
                c.drawLine(3,12,21,12,paint);
                for(int i=0;i<2;i++){
                    c.drawLine(3,12,8,7,paint);c.drawLine(3,12,8,17,paint);
                    c.rotate(180,12,12);
                }
            }
            if(mode==3){
                c.drawRect(3,10,14,21,paint);
                c.drawLine(12,3,21,3,paint);c.drawLine(21,3,21,12,paint);
                c.drawLine(21,3,12,12,paint);
            }
            c.restoreToCount(save);
        }
        @Override public void setTint(int color){paint.setColor(color);invalidateSelf();}
        @Override public void setAlpha(int value){paint.setAlpha(value);invalidateSelf();}
        @Override public void setColorFilter(ColorFilter filter){paint.setColorFilter(filter);invalidateSelf();}
        @SuppressWarnings("deprecation") @Override public int getOpacity(){return PixelFormat.TRANSLUCENT;}
    }
}
