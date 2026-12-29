package cn.aikanduanju.tv;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.view.View;
import android.widget.FrameLayout;

// The saved position can arrive after focus settles. Update this view in place
// so no poster request, selection or preview is restarted.
final class WatchBar extends View {
    private final Paint paint=new Paint();
    private float fraction;
    public WatchBar(Context context){
        super(context);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }
    WatchBar(Ui ui,FrameLayout parent,int x,int y,int width,Library.Season s){
        this(ui.activity);
        ui.put(parent,this,x,y,width,3);
        bind(s);
    }
    void bind(Library.Season s){
        fraction=(float)ShelfProgress.fraction(s);
        setVisibility(fraction>0?VISIBLE:INVISIBLE);
        invalidate();
    }
    @Override protected void onDraw(Canvas canvas){
        paint.setColor(0x80646771);
        canvas.drawRect(0,0,getWidth(),getHeight(),paint);
        paint.setColor(0xffff7663);
        canvas.drawRect(0,0,Math.max(1,getWidth()*fraction),getHeight(),paint);
    }
}
