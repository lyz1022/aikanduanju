package cn.aikanduanju.tv;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.app.ActivityManager;
import android.os.Build;
import android.util.Log;
import android.view.Gravity;
import android.view.SurfaceView;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;

/** A slow episode turn uses the previous surface's last buffer, never a captured frame.
 * Only the incoming surface is attached to the player. The old one cannot play sound.
 */
final class EpisodeSlide {
    static final int DIRECT_MS=220, DURATION_MS=210;
    private SurfaceView outgoing,incoming;
    private ValueAnimator animation;
    private int distance;

    static boolean shouldSlide(long elapsed,boolean full,boolean consumed){
        return full&&!consumed&&elapsed>=DIRECT_MS;
    }

    static boolean supported(MainActivity a){
        return Build.VERSION.SDK_INT>=30&&!a.ui.reducedMotion()
            &&!a.getSystemService(ActivityManager.class).isLowRamDevice()
            &&ValueAnimator.areAnimatorsEnabled();
    }

    SurfaceView stage(FrameLayout parent,SurfaceView old){
        if(outgoing!=null||!old.getHolder().getSurface().isValid()||parent.getHeight()==0)return old;
        outgoing=old;
        incoming=new SurfaceView(parent.getContext());
        distance=Math.max(parent.getHeight(),old.getHeight());
        incoming.setTranslationY(distance);
        parent.addView(incoming,new FrameLayout.LayoutParams(old.getWidth(),old.getHeight(),Gravity.CENTER));
        if(BuildConfig.DEBUG)Log.i("AikanTv","turn start");
        return incoming;
    }
    void reveal(long elapsed,boolean full,boolean consumed){
        if(outgoing==null)return;
        if(!shouldSlide(elapsed,full,consumed)){
            if(BuildConfig.DEBUG)Log.i("AikanTv","turn direct ms="+elapsed+" prepared="+consumed);
            finish();
            return;
        }
        if(BuildConfig.DEBUG)Log.i("AikanTv","turn slide ms="+elapsed);
        // Old and new pictures move together. Neither waits for the animation to decode.
        animation=ValueAnimator.ofFloat(0,1);
        animation.setDuration(DURATION_MS);
        animation.setInterpolator(new DecelerateInterpolator(1.4f));
        animation.addUpdateListener(frame->{
            if(animation!=frame)return;
            float offset=distance*(float)frame.getAnimatedValue();
            outgoing.setTranslationY(-offset);
            incoming.setTranslationY(distance-offset);
        });
        animation.addListener(new AnimatorListenerAdapter(){
            @Override public void onAnimationEnd(Animator done){if(done==animation)finish();}
        });
        animation.start();
    }
    void finish(){
        if(animation!=null){
            ValueAnimator prior=animation;
            animation=null;
            prior.cancel();
        }
        if(outgoing!=null){
            incoming.setTranslationY(0);
            if(outgoing.getParent() instanceof FrameLayout parent)parent.removeView(outgoing);
            outgoing=incoming=null;
        }
    }
}
