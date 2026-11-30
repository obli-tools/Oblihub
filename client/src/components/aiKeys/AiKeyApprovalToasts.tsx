import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useSocket } from '@/hooks/useSocket';

/** A live toast for each new approval request of the user's AI keys (socket AI_KEY_APPROVAL). */
export function AiKeyApprovalToasts() {
  const socket = useSocket();
  const navigate = useNavigate();
  useEffect(() => {
    const onApproval = (p: { approvalId: number; keyName: string; summary: string }) => {
      toast((t) => (
        <button className="text-left text-sm" onClick={() => { toast.dismiss(t.id); navigate('/profile#ai-approvals'); }}>
          <span className="block font-medium">AI key “{p.keyName}” asks your approval (#{p.approvalId})</span>
          <span className="block text-xs opacity-80 break-all">{p.summary}</span>
          <span className="block text-xs underline mt-1">Review in your profile</span>
        </button>
      ), { duration: 20_000, icon: '🔐' });
    };
    socket.on('AI_KEY_APPROVAL', onApproval);
    return () => { socket.off('AI_KEY_APPROVAL', onApproval); };
  }, [socket, navigate]);
  return null;
}
