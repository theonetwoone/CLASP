"""Only the local desktop controllers apply measured context increases."""
from catalog import ROOT, catalog, data

def desktop_profiles():
    profiles=catalog()
    import clasp_vision
    if 'qwen4-abliterated' in profiles and clasp_vision.ready():
        profiles[clasp_vision.NAME]=clasp_vision.profile(profiles['qwen4-abliterated'])
    try:
        limits=data(ROOT/'desktop-contexts.json',limit=8192)
    except (OSError,ValueError,TypeError):
        return profiles
    if isinstance(limits,dict):
        for name,value in limits.items():
            if (name!=clasp_vision.NAME and name in profiles and type(value) is int and value>profiles[name]['context']
                and 98304<=value<=204800 and value%256==0):
                profiles[name]['context']=value
    return profiles
