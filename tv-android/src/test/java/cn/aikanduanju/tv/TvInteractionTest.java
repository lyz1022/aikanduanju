package cn.aikanduanju.tv;

import org.junit.Test;
import static org.junit.Assert.*;

public class TvInteractionTest {
    @Test public void seekPreviewUsesTheSameTenthsAtMinuteBoundaries(){
        assertEquals("00:00.0",PlayerFeedback.seekStamp(0));
        assertEquals("00:59.9",PlayerFeedback.seekStamp(59999));
        assertEquals("01:00.0",PlayerFeedback.seekStamp(60000));
        assertEquals("02:01.3",PlayerFeedback.seekStamp(121317));
    }

    @Test public void preferAnUninterruptedCutForPreparedAndFastTransitions(){
        assertFalse(EpisodeSlide.shouldSlide(100,true,false));
        assertFalse(EpisodeSlide.shouldSlide(219,true,false));
        assertTrue(EpisodeSlide.shouldSlide(220,true,false));
        assertTrue(EpisodeSlide.shouldSlide(950,true,false));
        assertFalse(EpisodeSlide.shouldSlide(950,true,true));
        assertFalse(EpisodeSlide.shouldSlide(950,false,false));
    }
    @Test public void movingWindowPreservesShapeAndStaysInsideSafeBounds(){
        for(float ratio:new float[]{16f/9f,9f/16f,1,4f/3f,2.39f}){
            SeekWindow.Bounds b=new SeekWindow.Bounds(ratio);
            assertEquals(ratio,(float)b.videoWidth/b.videoHeight,.02f);
            assertTrue(SeekWindow.BOTTOM-b.height>260);
            assertEquals(54,b.left(0,30000),.01f);
            assertEquals(906,b.left(30000,30000)+b.width,.01f);
            assertEquals(480,b.left(15000,30000)+b.width*.5f,.01f);
            float previous=0;
            for(int n=0;n<30000;n+=101){
                float x=b.left(n,30000);
                assertTrue(x>=previous&&x>=54&&x+b.width<=906);
                previous=x;
            }
        }
    }
}
