package cn.aikanduanju.tv;

import android.app.Activity;
import android.content.Context;
import android.graphics.*;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.os.Build;
import android.text.TextUtils;
import android.util.*;
import android.view.*;
import android.widget.*;

// 960 × 540 logical frame. Content starts at x=54 and y=32, inside a 5% overscan on all sides.
final class Ui {
    static final int INK=VisualSpec.INK, MUTED=VisualSpec.MUTED, DIM=VisualSpec.DIM, BG=VisualSpec.BG;
    static final int ACCENT=VisualSpec.ACCENT, CTA=VisualSpec.CTA, PANEL=VisualSpec.PANEL;
    static final int PINNED=VisualSpec.PINNED, SCRIM=VisualSpec.SCRIM, SELECTED=VisualSpec.SELECTED;
    final Activity activity;
    final FrameLayout stage;
    float scale = 1;
    int dx, dy;

    Ui(Activity activity, FrameLayout stage) { this.activity=activity; this.stage=stage; }
    // This device setting also applies on the member wheel before signing in.
    boolean reducedMotion() {return reducedMotion(activity);}
    static boolean reducedMotion(Context context) {
        return context.getSharedPreferences("tv.display",Context.MODE_PRIVATE).getBoolean("reducedMotion",false);
    }
    void reducedMotion(boolean enabled) {
        activity.getSharedPreferences("tv.display",Activity.MODE_PRIVATE).edit().putBoolean("reducedMotion",enabled).apply();
    }
    void fit() {
        scale = Math.min(stage.getWidth()/960f,stage.getHeight()/540f);
        dx = (stage.getWidth()-u(960))/2;
        dy = (stage.getHeight()-u(540))/2;
    }
    int u(int points) { return Math.round(points*scale); }
    int u(float points) { return Math.round(points*scale); }
    <V extends View> V put(FrameLayout parent, V v, int x, int y, int w, int h) {
        FrameLayout.LayoutParams params=new FrameLayout.LayoutParams(u(w),u(h));
        params.leftMargin=u(x)+(parent.getParent()==stage || parent==stage ? dx : 0);
        params.topMargin=u(y)+(parent.getParent()==stage || parent==stage ? dy : 0);
        params.gravity=Gravity.TOP|Gravity.START;
        // Only a menu switch should sound. Keep native clicks silent too.
        v.setSoundEffectsEnabled(false);
        parent.addView(v,params);
        return v;
    }
    FrameLayout layer(int color) {
        FrameLayout f = new FrameLayout(activity);
        f.setBackgroundColor(color);
        stage.addView(f,new FrameLayout.LayoutParams(-1,-1));
        return f;
    }
    // Keep artwork in screen coordinates, below both the header and the shelf.
    // Overlay views never receive focus or intercept remote navigation.
    FrameLayout backdrop(FrameLayout root) {
        FrameLayout layer=put(root,new FrameLayout(activity),0,0,960,540);
        root.removeView(layer);
        root.addView(layer,0);
        return layer;
    }
    void emptyArt(FrameLayout layer,int drawable){
        GradientDrawable glow=new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
            new int[]{0x66b04b39,0x00262a3d});
        glow.setGradientType(GradientDrawable.RADIAL_GRADIENT);
        glow.setGradientRadius(u(296));
        put(layer,new View(activity),411,4,600,600).setBackground(glow);
        put(layer,new ImageView(activity),536,158,340,268).setImageResource(drawable);
    }
    TextView emptyShelf(FrameLayout layer,FrameLayout body,int drawable,String title,String text,
                        String action,Runnable click){
        if(drawable!=0)emptyArt(layer,drawable);
        label(body,title,52,129,490,56,34,INK,true);
        label(body,text,53,189,504,35,18,MUTED,false);
        return button(body,action,53,252,176,43,true,click);
    }
    ImageView shelfArtwork(FrameLayout layer,boolean fullHeight,boolean toolbar) {
        return shelfArtwork(layer,fullHeight,toolbar,null);
    }
    // Posters and the moving preview live below the same three gradients.
    // Changing the picture never replaces or occludes the navigation layer.
    ImageView shelfArtwork(FrameLayout layer,boolean fullHeight,boolean toolbar,FrameLayout video) {
        int height=fullHeight?540:370;
        ImageView image=put(layer,new ImageView(activity),0,0,960,height);
        image.setScaleType(ImageView.ScaleType.CENTER_CROP);
        if(video!=null)put(layer,video,0,0,960,height);
        put(layer,new View(activity),0,0,video==null?820:735,height).setBackground(new GradientDrawable(
            GradientDrawable.Orientation.LEFT_RIGHT,VisualSpec.titleShade()));
        int fade=video!=null?207:fullHeight?244:166;
        int[] bottom=video!=null?new int[]{0x00101217,0xa2101217,0xd9101217,0xe0101217,BG}
            :fullHeight?new int[]{0x00101217,0x20101217,0xa9101217,BG}
            :new int[]{0x00101217,0x30101217,0x95101217,0xd6101217,BG};
        put(layer,new View(activity),0,fade,960,height-fade).setBackground(new GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,bottom));
        put(layer,new View(activity),0,0,960,toolbar?240:148).setBackground(new GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,VisualSpec.topShade()));
        return image;
    }
    GradientDrawable box(int fill,int stroke,int radius) {
        GradientDrawable bg=new GradientDrawable();
        bg.setColor(fill);
        bg.setCornerRadius(u(radius));
        if(stroke!=0) bg.setStroke(Math.max(2,u(2.4f)),stroke);
        return bg;
    }
    GradientDrawable dialogSurface(){return box(VisualSpec.DIALOG,0,VisualSpec.DIALOG_RADIUS);}
    GradientDrawable drawerSurface(){
        return new GradientDrawable(GradientDrawable.Orientation.TL_BR,
            new int[]{0xff1d1e24,0xff141519,0xff101114});
    }
    void posterCard(FrameLayout card){
        card.setBackground(box(PANEL,0,VisualSpec.CARD_RADIUS));card.setClipToOutline(true);
    }
    void outline(FrameLayout card,boolean focused,int radius){
        if(!focused){card.setForeground(null);return;}
        // A dark keyline separates the white focus stroke from light covers.
        GradientDrawable keyline=box(Color.TRANSPARENT,BG,radius);
        keyline.setStroke(u(4),BG);
        card.setForeground(new LayerDrawable(new Drawable[]{keyline,box(Color.TRANSPARENT,INK,radius)}));
    }
    void focusCard(FrameLayout card,boolean focused){outline(card,focused,VisualSpec.CARD_RADIUS);}
    void pill(TextView item,boolean focused,boolean selected,int normal,int radius){
        item.setTextColor(focused?BG:selected?ACCENT:normal);
        item.setBackground(box(focused?INK:selected?SELECTED:0,0,radius));
    }
    TextView status(FrameLayout parent,String message,int x,int y,int width,boolean loading){
        return headline(parent,message,x,y,width,loading?38:57,loading?18:22);
    }
    void seasonBadge(FrameLayout card,Library.Season season,int cardWidth) {
        String title=ChannelCatalog.badge(season);
        if(title.isEmpty())return;
        int width=Math.min(cardWidth-12,Math.max(48,title.length()*14+8));
        TextView badge=label(card,title,6,6,width,21,14,INK,true);
        badge.setBackground(box(0xe0101217,0,5));
        badge.setGravity(Gravity.CENTER);
        if(Build.VERSION.SDK_INT>=26)badge.setAutoSizeTextTypeUniformWithConfiguration(u(11),u(14),Math.max(1,u(1)),TypedValue.COMPLEX_UNIT_PX);
    }
    TextView label(FrameLayout root,String text,int x,int y,int w,int h,int size,int color,boolean bold) {
        TextView v=put(root,new TextView(activity),x,y,w,h);
        v.setText(text);
        v.setMaxLines(1);
        v.setIncludeFontPadding(false);
        v.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
        v.setEllipsize(TextUtils.TruncateAt.END);
        v.setTextSize(TypedValue.COMPLEX_UNIT_PX,u(size));
        v.setTextColor(color);
        if(bold)v.setTypeface(Typeface.DEFAULT_BOLD);
        return v;
    }
    TextView headline(FrameLayout root,String text,int x,int y,int w,int h,int size) {
        TextView v=label(root,text,x,y,w,h,size,INK,true);
        v.setMaxLines(2);
        if(Build.VERSION.SDK_INT>=26&&size>15)
            v.setAutoSizeTextTypeUniformWithConfiguration(u(15),u(size),Math.max(1,u(1)),TypedValue.COMPLEX_UNIT_PX);
        return v;
    }
    TextView heroTitle(FrameLayout parent,String text,int x,int y,int width,int height,int size) {
        TextView title=label(parent,text,x,y,width,height,size,INK,true);
        bindHeroTitle(title,text,width,size);
        return title;
    }
    void bindHeroTitle(TextView title,String text,int width,int size) {
        if(Build.VERSION.SDK_INT>=26)title.setAutoSizeTextTypeWithDefaults(TextView.AUTO_SIZE_TEXT_TYPE_NONE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_PX,u(size));
        title.setText(text);
        title.setMaxLines(1);
        // Keep short titles on one line. For long titles let Android balance
        // both lines and respect punctuation, graphemes and Latin word breaks.
        float pixels=title.getPaint().measureText(text);
        float scaled=title.getTextSize()*u(width)/Math.max(1f,pixels);
        if(!text.contains("\n")&&scaled>=u(Math.min(size,32))){
            title.setTextSize(TypedValue.COMPLEX_UNIT_PX,Math.min(title.getTextSize(),(float)Math.floor(scaled)));
        }else{
            title.setMaxLines(2);
            if(Build.VERSION.SDK_INT>=29)
                title.setBreakStrategy(android.graphics.text.LineBreaker.BREAK_STRATEGY_BALANCED);
            title.setHyphenationFrequency(android.text.Layout.HYPHENATION_FREQUENCY_NONE);
            int maximum=Math.min(size,Math.min(34,Math.round(title.getLayoutParams().height/(2.5f*scale))));
            if(Build.VERSION.SDK_INT>=26)
                title.setAutoSizeTextTypeUniformWithConfiguration(u(16),u(maximum),Math.max(1,u(1)),TypedValue.COMPLEX_UNIT_PX);
            else title.setTextSize(TypedValue.COMPLEX_UNIT_PX,Math.min(u(maximum),Math.max(u(16),(float)Math.floor(1.88f*scaled))));
        }
        title.setShadowLayer(u(5),0,u(1),0x98000000);
    }
    TextView button(FrameLayout root,String text,int x,int y,int w,int h,boolean selected,Runnable run) {
        TextView v=label(root,text,x,y,w,h,16,INK,true);
        // Keep the custom pill or rounded focus background free of the
        // rectangular system highlight used by some Android launchers.
        if(Build.VERSION.SDK_INT>=26)v.setDefaultFocusHighlightEnabled(false);
        v.setGravity(Gravity.CENTER);
        v.setPadding(u(5),0,u(5),0);
        v.setFocusable(true);
        v.setClickable(true);
        v.setOnClickListener(view->run.run());
        v.setOnFocusChangeListener((view,focus)->style(v,selected,focus));
        style(v,selected,false);
        return v;
    }
    void style(TextView v,boolean selected,boolean focus) {
        v.setBackground(box(focus?INK:selected?CTA:PANEL,0,8));
        v.setTextColor(focus?BG:INK);
    }

    // A newly attached page can already own focus while Android's ViewGroup
    // still skips the child during key dispatch until the first layout.
    static void remoteKeys(View target,View.OnKeyListener listener) {
        target.setOnKeyListener(listener);
        target.setTag(R.id.tv_remote_keys,listener);
    }
    static boolean beforeLayout(View target,KeyEvent event) {
        if(target==null||target.isLaidOut()||!target.isFocused()||!target.isEnabled()
            ||!target.isAttachedToWindow()||!target.isShown())return false;
        int key=event.getKeyCode();
        if((key<KeyEvent.KEYCODE_DPAD_UP||key>KeyEvent.KEYCODE_DPAD_CENTER)
            &&key!=KeyEvent.KEYCODE_PAGE_UP&&key!=KeyEvent.KEYCODE_PAGE_DOWN
            &&key!=KeyEvent.KEYCODE_ENTER&&key!=KeyEvent.KEYCODE_NUMPAD_ENTER&&key!=KeyEvent.KEYCODE_SPACE)return false;
        Object handler=target.getTag(R.id.tv_remote_keys);
        if(!(handler instanceof View.OnKeyListener))return false;
        // Leaf buttons retain their native press, cancel and click handling.
        return target instanceof ViewGroup?((View.OnKeyListener)handler).onKey(target,key,event)
            :target.dispatchKeyEvent(event);
    }

    // No smooth/animated scrolling during remote repeats. A page swaps its few visible cells in place.
    static void focus(View v) {
        if (v == null || !v.isShown()) return;
        if(v.isInTouchMode()&&!v.isFocusableInTouchMode())v.requestFocusFromTouch();
        else v.requestFocus();
    }
    void markFocus(long eventAt) {
        if (!BuildConfig.DEBUG) return;
        if(Build.VERSION.SDK_INT>=29 && stage.isHardwareAccelerated()) {
            stage.getViewTreeObserver().registerFrameCommitCallback(()->{
                View target=stage.findFocus();
                Log.i("AikanTv","committed ms="+(android.os.SystemClock.uptimeMillis()-eventAt)
                    +" valid="+(target!=null&&target.isShown()&&target.isFocusable()));
            });
            return;
        }
        stage.getViewTreeObserver().addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener() {
            public boolean onPreDraw() {
                stage.getViewTreeObserver().removeOnPreDrawListener(this);
                View target=stage.findFocus();
                Log.i("AikanTv","focus ms="+(android.os.SystemClock.uptimeMillis()-eventAt)
                    +" valid="+(target!=null&&target.isShown()&&target.isFocusable()));
                return true;
            }
        });
    }
}
